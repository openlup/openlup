import { type ChangeEvent, type FormEvent, createElement as h, useCallback, useEffect, useRef, useState } from 'react';
import { act, browserIdentifierUnavailable, createBrowserIdentifier, isOperationValue, uncertainAction, type OperationValue } from '../api.ts';
import type { Locale } from '../../shared/locales.ts';
import { callAdminOp, formatMinorMoney } from './api.ts';

type Preview = OperationValue<'operator.refundPreview'>;
type Block = NonNullable<Preview['blocked']>;
type Target = NonNullable<Preview['offer']>['target'];
/** The form also tells a return without a single matching refund, and one that a recorded refund paid, from the rest. */
type Steps = Block | 'return_refund_parts' | 'return_refunded';

/** Which refund a return with its own approved amount can still be matched to. */
const matchedAmount = (pl: boolean) => pl
  ? 'Sklep łączy zwrot pieniędzy z tym zwrotem towaru tylko wtedy, gdy obejmuje on te sztuki po zapłaconej cenie, z dostawą albo bez. Po każdej innej kwocie zwrot towaru zostanie na liście. Dodaj notatkę do zamówienia, żeby nikt nie zapłacił drugi raz.'
  : 'The store connects a refund to this return only when it covers these units at the price paid, with or without delivery. After any other amount the return stays in the list. Add an order note, so that nobody pays it again.';

/** What the operator does next when the store does not send the refund. */
function nextSteps(blocked: Steps, pl: boolean): readonly string[] {
  const reopen = pl ? 'Otwórz zamówienie ponownie. Zwrot jest zakończony, gdy widzisz „Zwrócono pieniądze” i saldo bez uwag.'
    : 'Reopen the order. The refund is complete when it shows “Refunded” and a balance without a warning.';
  const byHand = pl ? 'Nie używaj „Zapisz wykonany zwrot zewnętrzny”. Taki wpis nie dowodzi zwrotu i na dobę od zamówienia wstrzymuje zmiany cen.'
    : 'Do not use “Record completed external refund”. That entry proves no refund and stops price changes until the order is 24 hours old.';
  const match = pl ? 'Zamówienie pokaże potem „Płatność wymaga weryfikacji”. Podaj osobie, która utrzymuje sklep, numer zamówienia i numer zdarzenia (evt_…) tego zwrotu, żeby uzgodniła zapisy. Nie zwracaj kwoty drugi raz.'
    : 'The order then shows “Payment requires review”. Give the person who runs the store the order number and the event number (evt_…) of the refund, so that they match the records. Do not refund the amount again.';
  const confirmed = pl ? 'Dostawca płatności potwierdził zwrot, którego nie wysłał sklep. Nie zwracaj kwoty drugi raz.'
    : 'The payment provider confirmed a refund that the store did not send. Do not refund the amount again.';
  const simulated = pl ? 'Płatność była testowa, więc nie ma pieniędzy do oddania. Opłacone zamówienie możesz oznaczyć przez „Zapisz wykonany zwrot zewnętrzny” z powodem „płatność testowa”. Zmiany cen ruszą wtedy, gdy zamówienie będzie miało 24 godziny. Jeśli wysyłka już trwa, dodaj tylko notatkę.'
    : 'The payment was a test, so there is no money to return. You can mark a paid order with “Record completed external refund” and the reason “test payment”. Price changes then work again when the order is 24 hours old. If shipping has started, only add a note.';
  const steps: Record<Steps, readonly string[]> = pl ? {
    pending: ['Zwrot wysłany. Czeka na podpisane potwierdzenie dostawcy płatności.', 'Wybierz „Sprawdź wynik”. Nie wysyłaj drugiego zwrotu.',
      'Jeśli odpowiedź się nie zmienia, podaj numer zamówienia osobie, która utrzymuje sklep.'],
    unknown: ['Dostawca nie odpowiedział, więc wynik zwrotu jest nieznany.', 'Wybierz „Sprawdź wynik”. Sklep odszuka ten zwrot u dostawcy i nie wyśle drugiego.',
      'Jeśli dostawca go nie zna, po godzinie to samo sprawdzenie zwolni kwotę i możesz zacząć od nowa.'],
    refunded: ['Całość została już zwrócona.'],
    recorded: ['To zamówienie oznaczono ręcznie jako zwrócone poza sklepem.', 'Sprawdź zwrot tam, gdzie go wykonano. Sklep nie wyśle drugiego.'],
    unpaid: ['Do tego zamówienia nie ma zaksięgowanej płatności, którą można zwrócić.'],
    renewal: ['Sklep nie wysyła zwrotów za odnowienia subskrypcji.', 'Zwróć kwotę w panelu dostawcy płatności.', match],
    renewal_simulator: ['Sklep nie wysyła zwrotów za odnowienia subskrypcji.', simulated],
    tax_simulator: ['To zamówienie ma osobno naliczony podatek od sprzedaży. Sklep nie zwraca takich zamówień sam, bo podatek trzeba skorygować razem z kwotą.',
      simulated],
    observed: [confirmed, match],
    tax_items_observed: [confirmed, 'To zamówienie ma osobno naliczony podatek od sprzedaży. Trzeba jeszcze zapisać korektę podatku.',
      '1. Przekaż osobie, która utrzymuje sklep: numer zamówienia, numer zdarzenia (evt_…) z panelu dostawcy, zwrócone pozycje i ilości. Uruchomi reconcileStripeOrderRefund według docs/customization.md.',
      '2. ' + reopen],
    tax_provider_observed: [confirmed, 'Po pełnym zwrocie sklep wysyła korektę podatku. Po zwrocie części przekaż numer zamówienia i kwotę osobie, która rozlicza podatek.',
      'Zamówienie dalej pokazuje „Płatność wymaga weryfikacji”, bo zwrotu nie wysłał sklep.'],
    tax_items: ['To zamówienie ma osobno naliczony podatek od sprzedaży. Kwotę i podatek trzeba skorygować razem, w sprawdzanej procedurze.',
      '1. Zwróć kwotę w panelu dostawcy płatności. Zapisz, których pozycji i ilu sztuk dotyczy.',
      '2. Zapisz numer zdarzenia (evt_…) tego zwrotu z panelu dostawcy.',
      '3. Przekaż osobie, która utrzymuje sklep: numer zamówienia, numer zdarzenia, pozycje i ilości. Uruchomi reconcileStripeOrderRefund według docs/customization.md i zapisze korektę podatku.',
      '4. ' + reopen, byHand],
    tax_provider: ['To zamówienie ma osobno naliczony podatek od sprzedaży. Kwotę i podatek trzeba skorygować razem, w sprawdzanej procedurze.',
      '1. Cały zwrot: zwróć pełną kwotę w panelu dostawcy płatności. Po podpisanym potwierdzeniu sklep oznaczy zamówienie i wyśle korektę podatku.',
      '2. Część kwoty: zwróć ją w panelu dostawcy i przekaż numer zamówienia i kwotę osobie, która rozlicza podatek. Sklep nie koryguje tu podatku od części.',
      '3. Otwórz zamówienie ponownie i sprawdź jego stan.', byHand],
    tax_sale: ['Podatek od tej sprzedaży nie jest jeszcze zapisany u dostawcy podatku. Sklep zwraca kwotę dopiero wtedy, gdy może ją skorygować razem z podatkiem. Nic nie wysłano.',
      'Wybierz „Sprawdź wynik”. Sklep zapisze sprzedaż i pokaże kwotę zwrotu.',
      'Jeśli to się powtarza, podaj numer zamówienia osobie, która utrzymuje sklep.'],
    tax_correction: ['Pieniądze zostały zwrócone. Korekta podatku jeszcze czeka. Nie zwracaj kwoty drugi raz.',
      'Wybierz „Sprawdź wynik”. Sklep ponowi samą korektę podatku i nie wyśle pieniędzy. Zadanie w tle też ją ponawia.',
      'Jeśli to się powtarza, podaj numer zamówienia osobie, która utrzymuje sklep.'],
    tax_part: ['To zamówienie ma osobno naliczony podatek od sprzedaży. Sklep zwraca je tylko w całości.',
      'Część kwoty wymaga sprawdzanej procedury: zwróć ją w panelu dostawcy płatności i przekaż numer zamówienia i kwotę osobie, która rozlicza podatek. Sklep nie koryguje tu podatku od części.', byHand],
    provider: ['Połączenie z tym dostawcą płatności nie wysyła zwrotów ze sklepu.', 'Zwróć kwotę w panelu dostawcy.', match, byHand],
    group: ['Część subskrypcji z tego zamówienia czeka na aktywację albo na własny zwrot.', 'Zakończ najpierw „Aktywacja subskrypcji” w tym zamówieniu.'],
    review: ['Zapisy płatności i zwrotów tego zamówienia nie zgadzają się.', 'Porównaj je z panelem dostawcy płatności. Nie wysyłaj zwrotu, dopóki ich nie wyjaśnisz.'],
    return_open: ['Ten zwrot towaru nie jest zatwierdzony do wypłaty.', 'Zatwierdź go z pełną refundacją.'],
    return_waiting: ['Towar jeszcze nie dotarł.', 'Potwierdź odbiór pozycji, a potem zwróć pieniądze.'],
    return_items: ['Jedna z tych pozycji ma kilka cen, więc sama ilość nie wskazuje kwoty.', 'Otwórz zamówienie i zwróć pozycje tam. Potem wróć tutaj i wskaż ten zwrot.'],
    return_amount: ['Zatwierdzona kwota różni się od zapłaconej ceny zwróconych sztuk. Sklep zwraca całe sztuki po zapłaconej cenie.',
      '1. Aby oddać cenę tych sztuk, otwórz zamówienie i zwróć pozycje tam. Jeśli kwota obejmuje dostawę, zwróć tam wszystko, co pozostało. Potem wróć tutaj i wskaż ten zwrot.',
      '2. Inną kwotę zwróć w panelu dostawcy płatności. ' + matchedAmount(pl)],
    return_refund_found: ['Zwrot z tego zamówienia obejmuje już takie sztuki. Sklep nie wie, czy zapłacił za ten zwrot towaru. Nic nie wysłano.',
      '1. Jeśli zapłacił, wskaż go poniżej. Sklep zapisze to i nie wyśle pieniędzy.',
      '2. Jeśli nie, na przykład był to gest dobrej woli, otwórz zamówienie i zwróć przyjęte sztuki. Potem wróć tutaj i wskaż ten nowy zwrot.'],
    return_refund_parts: ['Zwroty z tego zamówienia obejmują część tych sztuk, ale żaden nie obejmuje wszystkich. Nic nie wysłano.',
      '1. Otwórz zamówienie i porównaj jego zwroty z tym zwrotem towaru.',
      '2. Jeśli za niego zapłaciły, zwróć tam tylko to, czego brakuje, albo nic. Sklep zapisuje jeden zwrot pieniędzy na zwrot towaru, więc ten zostanie na liście. Dodaj notatkę do zamówienia, żeby nikt nie zapłacił drugi raz.',
      '3. Jeśli nie, na przykład był to gest dobrej woli, zwróć tam wszystkie przyjęte sztuki. Potem wróć tutaj i wskaż ten zwrot.'],
    return_refunded: ['Zapisany zwrot pieniędzy zapłacił za ten zwrot towaru. Nie zwracaj kwoty drugi raz.'],
  } : {
    pending: ['The refund was sent. It waits for the payment provider’s signed confirmation.', 'Choose “Check the outcome”. Do not send a second refund.',
      'If the answer stays the same, give the order number to the person who runs the store.'],
    unknown: ['The provider did not answer, so the outcome is unknown.', 'Choose “Check the outcome”. The store looks for this refund at the provider and sends no second one.',
      'If the provider does not know it, the same check releases the amount after one hour and you can start again.'],
    refunded: ['The whole amount has already been refunded.'],
    recorded: ['This order was recorded by hand as refunded outside the store.', 'Check the refund where it was made. The store will not send another.'],
    unpaid: ['This order has no settled payment to refund.'],
    renewal: ['The store does not send refunds for subscription renewals.', 'Refund the amount in the payment provider’s dashboard.', match],
    renewal_simulator: ['The store does not send refunds for subscription renewals.', simulated],
    tax_simulator: ['Sales tax was added to this order separately. The store does not refund such orders itself, because the tax must be corrected together with the money.',
      simulated],
    observed: [confirmed, match],
    tax_items_observed: [confirmed, 'Sales tax was added to this order separately. The tax correction still has to be recorded.',
      '1. Give the person who runs the store the order number, the event number (evt_…) from the provider’s dashboard, the refunded items and the quantities. They run reconcileStripeOrderRefund as docs/customization.md describes.',
      '2. ' + reopen],
    tax_provider_observed: [confirmed, 'After a full refund the store sends the tax correction. After a refund of a part, give the order number and the amount to the person who files your tax.',
      'The order keeps showing “Payment requires review”, because the store did not send the refund.'],
    tax_items: ['Sales tax was added to this order separately. The money and the tax must be corrected together, in a reviewed procedure.',
      '1. Refund the amount in the payment provider’s dashboard. Write down which items and how many it covers.',
      '2. Write down the event number (evt_…) of that refund from the provider’s dashboard.',
      '3. Give the person who runs the store the order number, the event number, the items and the quantities. They run reconcileStripeOrderRefund as docs/customization.md describes, which also records the tax correction.',
      '4. ' + reopen, byHand],
    tax_provider: ['Sales tax was added to this order separately. The money and the tax must be corrected together, in a reviewed procedure.',
      '1. Full refund: refund the whole amount in the payment provider’s dashboard. After the signed confirmation the store marks the order and sends the tax correction.',
      '2. Part of the amount: refund it in the provider’s dashboard and give the order number and the amount to the person who files your tax. The store corrects no tax for a part here.',
      '3. Reopen the order and check its status.', byHand],
    tax_sale: ['The sales tax of this order is not recorded at the tax provider yet. The store refunds the money only when it can correct the tax with it. Nothing was sent.',
      'Choose “Check the outcome”. The store records the sale and then shows the refund amount.',
      'If this happens again, give the order number to the person who runs the store.'],
    tax_correction: ['The money was refunded. The tax correction is still waiting. Do not refund the amount again.',
      'Choose “Check the outcome”. The store repeats only the tax correction and sends no money. The background task repeats it too.',
      'If this happens again, give the order number to the person who runs the store.'],
    tax_part: ['Sales tax was added to this order separately. The store refunds such an order only as a whole.',
      'A part needs the reviewed procedure: refund it in the payment provider’s dashboard and give the order number and the amount to the person who files your tax. The store corrects no tax for a part here.', byHand],
    provider: ['The connection to this payment provider sends no refunds from the store.', 'Refund the amount in the provider’s dashboard.', match, byHand],
    group: ['Part of the subscription in this order waits for activation or for its own refund.', 'Finish “Subscription activation” in this order first.'],
    review: ['The payment and refund records of this order do not match.', 'Compare them with the payment provider’s dashboard. Do not send a refund until they are explained.'],
    return_open: ['This return is not approved for a refund.', 'Approve it for a full refund.'],
    return_waiting: ['The goods have not arrived.', 'Confirm receipt of the items, then refund.'],
    return_items: ['One of these items was sold at more than one price, so its quantity alone does not give the amount.', 'Open the order and refund the items there. Then come back and choose that refund here.'],
    return_amount: ['The approved amount differs from the price paid for the returned units. The store refunds whole units at the price paid.',
      '1. To pay the price of these units, open the order and refund the items there. If the amount includes the delivery, refund everything that is left there. Then come back and choose that refund here.',
      '2. Refund any other amount in the payment provider’s dashboard. ' + matchedAmount(pl)],
    return_refund_found: ['A refund of this order already covers units like these. The store cannot tell whether it paid for this return. Nothing was sent.',
      '1. If it did, choose it below. The store records this and sends no money.',
      '2. If it did not, for example because it was a goodwill refund, open the order and refund the received units. Then come back and choose that new refund here.'],
    return_refund_parts: ['Refunds of this order cover some of these units, but none covers all of them. Nothing was sent.',
      '1. Open the order and compare its refunds with this return.',
      '2. If they paid for the return, refund there only what is still missing, or nothing. The store records one refund for a return, so this one stays in the list. Add an order note, so that nobody pays it again.',
      '3. If they did not, for example because it was a goodwill refund, refund all received units there. Then come back and choose that refund here.'],
    return_refunded: ['A recorded refund paid this return. Do not refund it again.'],
  };
  return steps[blocked];
}

/** One refund for an order or a received return. Choosing items shows the amount, and one confirmation sends it. */
export function RefundForm({ orderId, returnId, locale, disabled = false, onDone, onUnauthorized }: {
  readonly orderId: string;
  readonly returnId?: string;
  readonly locale: Locale;
  readonly disabled?: boolean;
  readonly onDone: () => Promise<unknown>;
  readonly onUnauthorized?: () => void;
}) {
  const pl = (locale as string) === 'pl';
  const [preview, setPreview] = useState<Preview | null>(null);
  const [partial, setPartial] = useState(false);
  const [units, setUnits] = useState<Record<number, number>>({});
  const [reason, setReason] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const [chosen, setChosen] = useState('');
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  // The key belongs to the confirmed refund. A second click or a lost reply repeats that refund.
  const pending = useRef<{ key: string; offer: NonNullable<Preview['offer']> } | null>(null);
  const [unanswered, setUnanswered] = useState(false);
  const read = useRef(0);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  const load = useCallback(async (target?: Target) => {
    const turn = ++read.current;
    setConfirmed(false);
    setChosen('');
    setPreview(current => current && { ...current, offer: null });
    const result = await callAdminOp('operator.refundPreview', { orderRef: orderId, ...(returnId ? { returnRef: returnId } : {}),
      ...(target ? { target } : {}), locale });
    if (!mounted.current || turn !== read.current) return;
    if (result.ok && isOperationValue('operator.refundPreview', result.value)) { setPreview(result.value); return; }
    if (!result.ok && result.code === 'operator_required') onUnauthorized?.();
    setStatus(pl ? 'Nie udało się odczytać kwoty zwrotu. Odśwież stronę i spróbuj ponownie.' : 'Could not read the refund amount. Refresh the page and try again.');
  }, [orderId, returnId, locale, pl, onUnauthorized]);
  useEffect(() => { void load(); }, [load]);

  const locked = busy || disabled || unanswered;
  const money = (amountMinor: number) => formatMinorMoney(amountMinor, preview!.currency, locale);
  const outcomes = {
    settled: pl ? 'Zwrot wykonany.' : 'Refund completed.',
    pending: pl ? 'Zwrot wysłany. Czeka na potwierdzenie dostawcy płatności.' : 'Refund sent. It waits for the payment provider’s confirmation.',
    unknown: pl ? 'Dostawca nie odpowiedział. Nie wysyłaj drugiego zwrotu. Sprawdź wynik.' : 'The provider did not answer. Do not send a second refund. Check the outcome.',
    refused: pl ? 'Dostawca odmówił zwrotu. Pieniądze nie zostały wysłane. Sprawdź płatność w jego panelu.'
      : 'The provider refused the refund. No money was sent. Check the payment in its dashboard.',
  } as const;

  function choose(ordinal: number, quantity: number) {
    const next = { ...units, [ordinal]: quantity };
    setUnits(next);
    const lines = Object.entries(next).filter(([, value]) => value > 0).map(([key, value]) => ({ sourceOrdinal: Number(key), quantity: value }));
    setStatus(null);
    if (lines.length) void load({ kind: 'lines', lines });
    else { read.current++; setConfirmed(false); setPreview(current => current && { ...current, offer: null }); }
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || disabled) return;
    if (!pending.current) {
      if (!preview?.offer || !confirmed || !reason.trim()) return;
      const key = createBrowserIdentifier();
      if (!key) { setStatus(browserIdentifierUnavailable); return; }
      pending.current = { key, offer: preview.offer };
    }
    const { key, offer } = pending.current;
    setBusy(true);
    setStatus(null);
    const result = await act('operator.refundOrder', { orderRef: orderId, ...(returnId ? { returnRef: returnId } : {}),
      ...offer, reason: reason.trim(), confirmed: true, locale }, key);
    if (!mounted.current) return;
    setBusy(false);
    if (!result.ok && uncertainAction(result)) {
      setUnanswered(true);
      setStatus(pl ? 'Sklep nie odpowiedział. Ponów to samo żądanie. Zwrot nie zostanie wysłany dwa razy.'
        : 'The store did not answer. Repeat the same request. The refund will not be sent twice.');
      return;
    }
    pending.current = null;
    setUnanswered(false);
    if (!result.ok && result.code === 'operator_required') onUnauthorized?.();
    setStatus(result.ok ? outcomes[result.value.status]
      : result.code === 'order_refund_amount_changed' ? (pl ? 'Kwota zmieniła się w międzyczasie. Nic nie wysłano. Sprawdź nową kwotę.' : 'The amount has changed. Nothing was sent. Check the new amount.')
      : pl ? 'Nic nie wysłano. Sprawdź stan zamówienia poniżej.' : 'Nothing was sent. Check the state of the order below.');
    setUnits({});
    setPartial(false);
    setReason('');
    await onDone();
    if (mounted.current) await load();
  }

  async function check() {
    setBusy(true);
    const result = await callAdminOp('operator.refundCheck', { orderRef: orderId, locale });
    if (!mounted.current) return;
    setBusy(false);
    const checked = result.ok && isOperationValue('operator.refundCheck', result.value) ? result.value : null;
    const answer = checked?.status;
    setStatus(checked?.tax === 'pending' ? (answer ? outcomes[answer] + ' ' : '') + (pl ? 'Podatek nadal czeka. To sprawdzenie nie wysłało pieniędzy. Spróbuj ponownie później.' : 'The tax is still waiting. This check sent no money. Try again later.')
      : checked?.tax === 'done' ? (pl ? 'Podatek zapisany.' : 'The tax is recorded.')
      : answer === undefined ? (pl ? 'Nie udało się sprawdzić wyniku. Spróbuj ponownie.' : 'Could not check the outcome. Try again.')
      : answer === 'refused' ? (pl ? 'Zwrot nie doszedł do skutku. Kwota jest znów wolna i możesz zacząć od nowa.' : 'That refund did not go through. The amount is free again and you can start over.')
      : answer ? outcomes[answer] : (pl ? 'Nie ma otwartego zwrotu.' : 'No refund is open.'));
    await onDone();
    if (mounted.current) await load();
  }

  async function link(event: FormEvent) {
    event.preventDefault();
    if (busy || disabled || !returnId || !chosen || !confirmed) return;
    setBusy(true);
    const result = await callAdminOp('operator.returnLinkRefund', { returnRef: returnId, refundRef: chosen, confirmed: true, locale });
    if (!mounted.current) return;
    setBusy(false);
    if (!result.ok && result.code === 'operator_required') onUnauthorized?.();
    setStatus(result.ok ? (pl ? 'Zapisano, że ten zwrot pieniędzy zapłacił za zwrot towaru. Nie wysłano pieniędzy.' : 'Recorded that this refund paid the return. No money was sent.')
      : uncertainAction(result) ? (pl ? 'Sklep nie potwierdził wyniku. Stan poniżej pokazuje, czy powiązanie jest zapisane. Nie wysłano pieniędzy.' : 'The store did not confirm the result. The state below shows whether this refund is recorded. No money was sent.')
      : pl ? 'Nic nie zapisano. Sprawdź stan poniżej.' : 'Nothing was recorded. Check the state below.');
    // Reloading the list closes this form, so a message about a missing result would be lost.
    if (result.ok) await onDone();
    if (mounted.current) await load();
  }

  const title = h('h4', null, pl ? 'Zwrot pieniędzy' : 'Refund');
  const answer = status && h('p', { role: 'status', 'data-testid': 'refund-status' }, status);
  if (!preview) return h('section', { 'data-testid': 'refund-form' }, title, answer);
  const found = preview.found.find(refund => refund.refundId === chosen);
  const steps = preview.blocked === 'return_refund_found' && !preview.found.length ? 'return_refund_parts'
    : preview.blocked === 'refunded' && returnId && preview.refundedMinor < preview.paidMinor ? 'return_refunded' : preview.blocked;
  if (steps && !unanswered) return h('section', { 'data-testid': 'refund-form', 'data-refund-blocked': preview.blocked }, title, answer,
    nextSteps(steps, pl).map((step, index) => h('p', { key: index }, step)),
    steps === 'provider' && preview.approvedMinor !== null && h('p', null, matchedAmount(pl)),
    ['pending', 'unknown', 'tax_sale', 'tax_correction'].includes(steps) && h('button', { type: 'button', disabled: busy || disabled, onClick: () => void check() },
      pl ? 'Sprawdź wynik' : 'Check the outcome'),
    returnId && preview.found.length > 0 && h('form', { onSubmit: link, 'data-testid': 'return-link-form' },
      h('fieldset', { disabled: busy || disabled }, h('legend', null, pl ? 'Który zwrot pieniędzy zapłacił za ten zwrot towaru?' : 'Which refund paid for this return?'),
        preview.found.map(({ refundId, amountMinor, createdAt }) => h('label', { key: refundId }, h('input', { type: 'radio', name: 'return-refund-' + returnId,
          value: refundId, checked: chosen === refundId, onChange: () => { setChosen(refundId); setConfirmed(false); } }),
        ` ${money(amountMinor)} · `, h('time', { dateTime: createdAt }, new Date(createdAt).toLocaleString(locale)))),
        found && h('label', null, h('input', { type: 'checkbox', required: true, checked: confirmed, onChange: event => setConfirmed(event.currentTarget.checked) }), ' ',
          pl ? `Potwierdzam, że zwrot ${money(found.amountMinor)} zapłacił za ten zwrot towaru` : `I confirm that the refund of ${money(found.amountMinor)} paid for this return`,
          preview.approvedMinor !== null && preview.approvedMinor !== found.amountMinor
            && (pl ? `, choć zatwierdzono ${money(preview.approvedMinor)}` : `, although ${money(preview.approvedMinor)} was approved`),
          pl ? '. Tego nie można cofnąć.' : '. This cannot be undone.')),
      h('button', { type: 'submit', disabled: busy || disabled || !found || !confirmed }, pl ? 'Zapisz powiązanie' : 'Record this refund')));
  const { offer } = preview;
  return h('form', { onSubmit: submit, 'data-testid': 'refund-form' }, title,
    h('p', null, pl ? 'Zapłacono ' : 'Paid ', money(preview.paidMinor), ' · ', pl ? 'Zwrócono ' : 'Refunded ', money(preview.refundedMinor)),
    preview.simulated && h('p', null, pl ? 'Płatność testowa. Zwrot zostanie zapisany od razu i nie przesyła prawdziwych pieniędzy.'
      : 'Test payment. The refund is recorded at once and moves no real money.'),
    returnId ? h('p', null, pl ? 'Zwrot obejmuje odebrane pozycje z tego zgłoszenia.' : 'The refund covers the received items of this return.')
      : h('fieldset', { disabled: locked },
        h('legend', null, pl ? 'Zakres zwrotu' : 'What to refund'),
        ([false, true] as const).map(value => h('label', { key: String(value) }, h('input', { type: 'radio', name: 'refund-scope-' + orderId,
          checked: partial === value, onChange: () => {
            setPartial(value); setUnits({}); setStatus(null);
            if (value) { read.current++; setConfirmed(false); setPreview({ ...preview, offer: null }); } else void load();
          } }), value ? (pl ? 'Wybrane pozycje' : 'Selected items')
          : (pl ? 'Wszystko, co pozostało, z dostawą' : 'Everything that is left, with delivery'))),
        partial && preview.wholeOnly ? h('div', { 'data-refund-part': 'reviewed' }, nextSteps('tax_part', pl).map((step, index) => h('p', { key: index }, step)))
        : partial && preview.lines.map(line => h('label', { key: line.sourceOrdinal }, `${line.title ?? line.sku ?? '#' + line.sourceOrdinal} `,
          h('select', { value: units[line.sourceOrdinal] ?? 0, disabled: !line.refundableQuantity, 'data-refund-line': line.sourceOrdinal,
            onChange: (event: ChangeEvent<HTMLSelectElement>) => choose(line.sourceOrdinal, Number(event.currentTarget.value)) },
          Array.from({ length: line.refundableQuantity + 1 }, (_, quantity) => h('option', { key: quantity, value: quantity }, quantity))),
          pl ? ` z ${line.paidQuantity}` : ` of ${line.paidQuantity}`))),
    offer && h('p', { 'data-testid': 'refund-amount' }, pl ? 'Kwota zwrotu: ' : 'Refund amount: ', h('strong', null, money(offer.amountMinor))),
    preview.subscription && h('p', null, pl ? 'Zwrot nie kończy subskrypcji. Anuluj ją osobno, jeśli trzeba.' : 'The refund does not end the subscription. Cancel it separately if needed.'),
    h('p', null, h('label', null, pl ? 'Powód ' : 'Reason ', h('input', { type: 'text', required: true, maxLength: 500, disabled: locked, value: reason,
      onChange: event => setReason(event.currentTarget.value) }))),
    h('p', null, h('label', null, h('input', { type: 'checkbox', required: true, disabled: locked || !offer, checked: confirmed,
      onChange: event => setConfirmed(event.currentTarget.checked) }), ' ',
    offer ? (pl ? `Potwierdzam zwrot ${money(offer.amountMinor)}` : `I confirm the refund of ${money(offer.amountMinor)}`)
      : (pl ? 'Wybierz pozycje, aby zobaczyć kwotę' : 'Select items to see the amount'))),
    answer,
    h('button', { type: 'submit', disabled: busy || disabled || (!unanswered && (!offer || !confirmed || !reason.trim())) },
      unanswered ? (pl ? 'Ponów to samo żądanie' : 'Repeat the same request') : (pl ? 'Zwróć pieniądze' : 'Refund')));
}
