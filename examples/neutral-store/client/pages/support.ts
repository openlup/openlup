import { watchAccountSession } from '../../shared/account-client.ts';
import { describeRequest } from '../../shared/support.ts';
import { isPolish } from '../../shared/routes.ts';
import type { PageContext } from '../context.ts';
import { act, actWithNewKey, createBrowserIdentifier, isOperationValue } from '../api.ts';
import { append, button, el } from '../dom.ts';

export function requestPanel(context: PageContext, orderRef?: string) {
  const pl = isPolish(context.locale);
  const output = el('div', { role: 'status' });
  const actions = el('fieldset');
  const panel = el('section', { class: 'panel', 'data-support-requests': '' },
    el('h2', {}, pl ? 'Twoje zgłoszenia' : 'Your requests'),
    el('p', {}, orderRef
      ? (pl ? 'Poproś o kontakt przed wysyłką. Adres pozostaje bez zmian.' : 'Ask for contact before dispatch. The address stays unchanged.')
      : (pl ? 'To prośby o rozpatrzenie. Sklep musi potwierdzić tożsamość przed realizacją.' :
        'These are requests for review. The store must verify your identity before acting.')),
    output, actions);
  function add(action: 'export' | 'erasure' | 'address', label: string) {
    const key = createBrowserIdentifier();
    const submit = button(label, async () => {
      if (!key) return;
      actions.disabled = true;
      const result = await act('account.support', orderRef ? { action, orderRef } : { action }, key);
      if (result.ok && isOperationValue('account.support', result.value) && result.value.requests[0]) {
        output.textContent = describeRequest(result.value.requests[0], pl);
        submit.disabled = true;
      } else {
        output.textContent = !result.ok && result.code === 'starter_address_review_unavailable'
          ? (pl ? 'Nie można zgłosić zmiany. Skontaktuj się ze sklepem.' : 'Address review unavailable. Contact the store.')
          : (pl ? 'Brak potwierdzenia. Ponów tę samą prośbę.' : 'No confirmation. Retry the same request.');
      }
      actions.disabled = false;
    });
    submit.disabled = !key;
    append(actions, submit);
  }
  async function load() {
    actions.replaceChildren();
    const result = await actWithNewKey('account.support', { action: 'list' });
    if (!result.ok || !isOperationValue('account.support', result.value)) {
      output.textContent = pl ? 'Zgłoszenia są niedostępne. Sprawdź logowanie.' : 'Requests unavailable. Check your sign-in.';
      return;
    }
    const rows = result.value.requests.filter(r => !orderRef || r.entityId === orderRef.toLowerCase());
    output.replaceChildren(...rows.map(r => el('p', {}, describeRequest(r, pl))));
    const open = (kind: string) => rows.some(r => r.kind === kind && r.status !== 'declined');
    if (orderRef) {
      if (!open('address')) add('address', pl ? 'Zgłoś zmianę adresu' : 'Request address correction');
    } else {
      if (!open('export')) add('export', pl ? 'Poproś o eksport danych' : 'Request data export');
      if (!open('erasure')) add('erasure', pl ? 'Poproś o usunięcie danych' : 'Request erasure');
    }
    append(actions, button(pl ? 'Odśwież zgłoszenia' : 'Refresh requests', load));
  }
  context.onDispose(watchAccountSession(() => panel.isConnected));
  void load();
  return panel;
}
