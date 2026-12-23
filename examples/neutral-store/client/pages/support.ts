import { watchAccountSession } from '../../shared/account-client.ts';
import { describeRequest, shipmentTopic, shipmentTopics, type DateSuggestion, type SupportRequest } from '../../shared/support.ts';
import { isPolish, routes } from '../../shared/routes.ts';
import type { PageContext } from '../context.ts';
import { act, actWithNewKey, createBrowserIdentifier, isOperationValue, type OperationInput } from '../api.ts';
import { append, button, el, link } from '../dom.ts';
import { buyerCopy, dateText } from '../buyer-view.ts';

type ReviewDate = (suggestion: DateSuggestion) => void;
/** `end` leaves only the buttons of sent requests, because the store accepts new ones for the current shipment only. */
type ShipmentHelp = { sent: boolean; end?: () => void };
export function shipmentRequestPanel(context: PageContext, row: { subscriptionId: string; nextCycleAt: string | null }, review: ReviewDate, help: ShipmentHelp) {
  const { subscriptionId, nextCycleAt } = row;
  if (!nextCycleAt) return null;
  const pl = isPolish(context.locale);
  const panel = el('details', { 'data-shipment-requests': subscriptionId },
    el('summary', {}, pl ? 'Pomoc przy jednej przesyłce' : 'Get help with one shipment'));
  // An account can display many agreements. Load only the shipment the buyer opens.
  panel.addEventListener('toggle', () => {
    if (panel.open && panel.childElementCount === 1)
      append(panel, supportPanel(context, undefined, { subscriptionId, nextCycleAt }, review, help));
  });
  if (context.query.get('sub') === subscriptionId && context.query.has('shipmentRequest')) panel.open = true;
  return panel;
}

export function requestPanel(context: PageContext, orderRef?: string) {
  const panel = supportPanel(context, orderRef);
  context.onDispose(watchAccountSession(() => panel.isConnected));
  return panel;
}

function supportPanel(context: PageContext, orderRef?: string, shipment?: { subscriptionId: string; nextCycleAt: string }, review?: ReviewDate, help?: ShipmentHelp) {
  const pl = isPolish(context.locale);
  const output = el('div', { role: 'status' }), message = el('p');
  // A message never replaces a confirmed request, because the buyer needs its reference.
  const say = (text: string) => { message.textContent = text; append(output, message); };
  const actions = el('fieldset'), sent = new Set<Element>(); let ended = false;
  if (help) help.end = () => { ended = true; actions.replaceChildren(...[...actions.children].filter(node => sent.has(node))); };
  const panel = el('section', { class: 'panel', 'data-support-requests': '' },
    el('h2', {}, pl ? 'Twoje zgłoszenia' : 'Your requests'),
    el('p', {}, shipment
      ? (pl ? 'Wybierz temat dotyczący tylko przesyłki przy odnowieniu ' : 'Choose a topic for just the shipment at renewal ')
        + dateText(context, shipment.nextCycleAt) + (pl ? '. Zgłoszenie nie zmienia zamówień ani ustawień subskrypcji.' :
          '. A request leaves existing orders and subscription defaults unchanged.')
      : orderRef
      ? (pl ? 'Poproś o kontakt przed wysyłką. Adres pozostaje bez zmian.' : 'Ask for contact before dispatch. The address stays unchanged.')
      : (pl ? 'To prośby o rozpatrzenie. Sklep musi potwierdzić tożsamość przed realizacją.' :
        'These are requests for review. The store must verify your identity before acting.')),
    output, actions);
  function description(row: SupportRequest) {
    const receipt = el('p', {}, describeRequest(row, pl, value => dateText(context, value, true)));
    if (row.kind === 'shipment' && row.suggestedAt) {
      const { requestId, entityId, nextCycleAt, suggestedAt } = row;
      const label = pl ? 'Sprawdź proponowany termin' : 'Review suggested date';
      append(receipt, review ? button(label, () => review({ requestId, entityId, nextCycleAt, suggestedAt }))
        : link(label, routes.account[context.locale] + '?' + new URLSearchParams({ sub: entityId, shipmentRequest: requestId })));
    }
    return receipt;
  }
  function add(input: Exclude<OperationInput<'account.support'>, { action: 'list' }>, label: string) {
    const key = createBrowserIdentifier();
    const submit = button(label, async () => {
      if (!key) return;
      actions.disabled = true;
      sent.add(submit); if (help) help.sent = true;
      const result = await act('account.support', input, key);
      if (result.ok && isOperationValue('account.support', result.value) && result.value.requests[0]) {
        message.remove(); append(output, description(result.value.requests[0]));
        submit.disabled = true;
      } else if (!result.ok && result.code === 'starter_shipment_review_unavailable') {
        say(pl ? 'Ta przesyłka jest niedostępna. Odśwież subskrypcję.' : 'This shipment is unavailable. Refresh the subscription.');
      } else {
        say(!result.ok && result.code === 'starter_address_review_unavailable'
          ? (pl ? 'Nie można zgłosić zmiany. Skontaktuj się ze sklepem.' : 'Address review unavailable. Contact the store.')
          : (pl ? 'Brak potwierdzenia. Ponów tę samą prośbę.' : 'No confirmation. Retry the same request.'));
      }
      actions.disabled = false;
    });
    submit.disabled = !key;
    append(actions, submit);
  }
  async function load() {
    actions.replaceChildren();
    const result = await actWithNewKey('account.support', { action: 'list', shipment });
    if (!result.ok || !isOperationValue('account.support', result.value)) {
      say(pl ? 'Zgłoszenia są niedostępne. Sprawdź logowanie.' : 'Requests unavailable. Check your sign-in.');
      return;
    }
    const rows = result.value.requests.filter(r => !orderRef || r.entityId === orderRef.toLowerCase());
    output.replaceChildren(...rows.map(description));
    if (!rows.length) say(buyerCopy.noRequests[context.locale]);
    const requested = shipment && context.query.get('sub') === shipment.subscriptionId && context.query.get('shipmentRequest');
    if (requested && !rows.some(row => row.requestId === requested)) {
      output.prepend(el('p', {}, pl ? 'Propozycja nie dotyczy obecnej przesyłki.' : 'The suggestion does not apply to this shipment.'));
    }
    if (ended) return;
    const open = (kind: string) => rows.some(r => r.kind === kind && r.status !== 'declined');
    if (shipment) {
      const topics = shipmentTopics(pl);
      for (const topic of shipmentTopic.options) {
        if (!rows.some(r => r.kind === 'shipment' && r.topic === topic && r.status !== 'declined'))
          add({ action: 'shipment', ...shipment, topic }, (pl ? 'Poproś o pomoc · ' : 'Request help · ') + topics[topic]);
      }
    } else if (orderRef) {
      if (!open('address')) add({ action: 'address', orderRef }, pl ? 'Zgłoś zmianę adresu' : 'Request address correction');
    } else {
      if (!open('export')) add({ action: 'export' }, pl ? 'Poproś o eksport danych' : 'Request data export');
      if (!open('erasure')) add({ action: 'erasure' }, pl ? 'Poproś o usunięcie danych' : 'Request erasure');
    }
    append(actions, button(pl ? 'Odśwież zgłoszenia' : 'Refresh requests', load));
  }
  void load();
  return panel;
}
