import { isPolish } from '../../shared/locales.ts';
import { bundleCommandInput } from '../../shared/operator-catalogue-operation-schemas.ts';
import { act, actWithNewKey, browserIdentifierUnavailable, createBrowserIdentifier, uncertainAction } from '../api.ts';
import type { PageContext } from '../context.ts';
import { button, el } from '../dom.ts';
import { refusal } from '../forms.ts';

export function boxEditor(context: PageContext) {
  const { config } = context;
  if (config.offer.purchaseSelectionVersion !== 2 || config.purchase.taxBasis === 'tax_exclusive'
    || config.features.acquisition || config.quote.acquisition.enabled) return null;
  const t = (en: string, pl: string) => isPolish(context.locale) ? pl : en;
  const operation = 'operator.bundleCommand';
  const review = el('div', { role: 'status', 'data-testid': 'box-review' });
  const result = el('div', { role: 'status' });
  const invalidate = () => { review.replaceChildren(); result.replaceChildren(); };
  const labels = {
    create: t('Create a draft', 'Utwórz szkic'),
    clone: t('Copy to a new version', 'Skopiuj do nowej wersji'),
    set_choice: t('Replace choices and limits', 'Zmień wybór i limity'),
    set_target_price: t('Set the gross price for both modes', 'Ustaw cenę brutto dla obu trybów'),
    deactivate: t('Withdraw from sale', 'Wycofaj ze sprzedaży'),
    activate: t('Activate for future purchases', 'Aktywuj dla przyszłych zakupów'),
    archive: t('Archive', 'Archiwizuj'),
    restore: t('Restore as draft', 'Przywróć jako szkic'),
  };
  const action = el('select', { name: 'action' }, ...Object.entries(labels).map(([value, name]) => el('option', { value }, name)));
  const code = el('input', { name: 'bundleCode', required: true, maxlength: 120 });
  const fields = el('div');
  const label = (name: string, control: HTMLElement) => el('label', {}, name, control);
  const number = (name: string, max = 99) => el('input', { type: 'number', name, min: 1, max, required: true });
  const preview = el('button', { type: 'submit', 'data-testid': 'box-preview' }, t('Preview', 'Podgląd'));
  const controls = el('fieldset', {}, label(t('Action', 'Czynność'), action), label(context.t('bundleCode'), code), fields, preview);
  const form = el('form', { class: 'action-form' }, controls);
  form.addEventListener('input', invalidate);

  function showFields() {
    invalidate();
    fields.replaceChildren();
    if (action.value === 'create') fields.append(label(context.t('bundleTitle'), el('input', { name: 'title', required: true })));
    if (action.value === 'clone') fields.append(label(t('New version code', 'Kod nowej wersji'),
      el('input', { name: 'newCode', required: true })), el('p', {}, t('A copy needs its own price.', 'Kopia wymaga własnej ceny.')));
    if (action.value === 'set_target_price') fields.append(label(context.t('amountMinor'), number('amountMinor', 2147483647)));
    if (action.value !== 'set_choice') return;
    const rows = el('div');
    function addRow() {
      invalidate();
      const sku = el('select', { name: 'sku', required: true }, el('option', { value: '' }, t('Choose', 'Wybierz')),
        ...config.offer.products.map(product => el('option', { value: product.sku }, product.sku)));
      const row = el('div', { class: 'form-grid' }, label('SKU', sku),
        label(t('Maximum per box', 'Limit w zestawie'), number('cap')),
        button(t('Remove', 'Usuń'), () => { row.remove(); invalidate(); }));
      rows.append(row);
    }
    const add = button(t('Add a choice', 'Dodaj opcję'), addRow);
    add.dataset.testid = 'box-add';
    fields.append(label(t('Units in the box', 'Liczba sztuk w zestawie'), number('quantity')), rows, add);
    addRow();
  }
  action.addEventListener('change', showFields);
  showFields();

  const fixes: Record<string, string> = {
    bundle_not_connected: t('Use a version code from the installed list.', 'Wybierz kod wersji z zainstalowanej listy.'),
    bundle_review_stale: t('The box, stock or prices changed. Preview again.', 'Zestaw, zapasy lub ceny uległy zmianie. Odśwież podgląd.'),
    bundle_clone_required: t('Copy this version before editing.', 'Przed edycją skopiuj tę wersję.'),
    bundle_not_ready: t('Check the target price, stock and both component prices.', 'Sprawdź cenę zestawu, zapasy i obie ceny składników.'),
    bundle_price_list_required: t('Check that the only effective gross price list for this market is the newest active list in this currency.',
      'Sprawdź, czy jedyny obowiązujący cennik brutto dla tego rynku jest najnowszym aktywnym cennikiem w tej walucie.'),
    bundle_restore_first: t('Restore this version as a draft first.', 'Najpierw przywróć tę wersję jako szkic.'),
    bundle_already_active: t('This version is already active.', 'Ta wersja jest już aktywna.'),
    bundle_withdraw_first: t('Withdraw the active version first.', 'Najpierw wycofaj aktywną wersję.'),
    starter_input_invalid: t('Use distinct SKUs and enough units to fill the box.', 'Użyj różnych SKU i limitów wystarczających do zapełnienia zestawu.'),
  };
  function problem(reason: string) { result.replaceChildren(refusal(context, reason, fixes[reason])); }
  async function inspect() {
    invalidate();
    const data = new FormData(form);
    const values = Object.fromEntries(data);
    const caps = data.getAll('cap');
    const parsed = bundleCommandInput.safeParse(action.value === 'set_choice'
      ? { action: action.value, bundleCode: code.value, quantity: Number(values.quantity), mode: 'dry_run',
        options: data.getAll('sku').map((sku, index) => ({ sku, quantity: Number(caps[index]) })) }
      : { ...values, ...(values.amountMinor && { amountMinor: Number(values.amountMinor) }), mode: 'dry_run' });
    if (!parsed.success) return problem('starter_input_invalid');
    const request = parsed.data;
    const key = createBrowserIdentifier();
    if (!key) return problem(browserIdentifierUnavailable);
    controls.disabled = true;
    const response = await actWithNewKey(operation, request);
    controls.disabled = false;
    if (!response.ok) return problem(response.code);
    const value = response.value;
    if (!value.dryRun || request.action === 'set_composition') return problem('starter_response_invalid');
    const name = labels[request.action];
    const missing = t('Unavailable', 'Niedostępne');
    const money = (price: number | null) => price === null ? missing : context.money(price);
    const confirmed = el('input', { type: 'checkbox', 'data-testid': 'box-confirm' });
    const commit = { ...request, mode: 'commit' as const, confirmed: true as const, review: value.review };
    const apply = button(t('Apply change', 'Zastosuj zmianę'), async () => {
      if (!confirmed.checked || apply.disabled) return;
      controls.disabled = confirmed.disabled = apply.disabled = true;
      const saved = await act(operation, commit, key);
      if (uncertainAction(saved)) {
        apply.disabled = false;
        apply.textContent = t('Retry the same change', 'Ponów tę samą zmianę');
        result.replaceChildren(t('No receipt. Retry to check the result.', 'Brak potwierdzenia. Ponów, aby sprawdzić wynik.'));
        return;
      }
      controls.disabled = false;
      invalidate();
      if (!saved.ok) return problem(saved.code);
      if (saved.value.dryRun) return problem('starter_response_invalid');
      code.value = saved.value.code;
      result.replaceChildren(t('Saved', 'Zapisano'), ' · ', name, ' · ', saved.value.code);
    });
    apply.dataset.testid = 'box-apply';
    apply.disabled = true;
    confirmed.addEventListener('change', () => { apply.disabled = !confirmed.checked; });
    review.replaceChildren(el('h4', {}, name, ' · ', request.bundleCode,
      request.action === 'clone' && ' → ' + value.code, request.action === 'create' && ' · ' + request.title),
    el('p', {}, t('Units', 'Sztuki'), ' ', value.quantity ?? '—', ' · ', t('Gross price for both modes', 'Cena brutto dla obu trybów'),
      ' ', value.targetPriceMinor === null ? t('Not set', 'Brak') : money(value.targetPriceMinor)),
    ...value.components.map(item => el('p', {}, el('strong', {}, item.sku), ' · ', t('Limit', 'Limit'), ' ', item.quantity,
      ' · ', t('Available', 'Dostępne'), ' ', item.stock ?? missing, ' · ', t('One-time', 'Jednorazowo'), ' ', money(item.oneTimeMinor),
      ' · ', t('Subscription', 'Subskrypcja'), ' ', money(item.subscriptionMinor))),
    label(t('I confirm this change', 'Potwierdzam tę zmianę'), confirmed), apply);
  }
  form.addEventListener('submit', event => { event.preventDefault(); void inspect(); });
  return el('section', { id: 'box-editor' }, el('h3', {}, t('Selectable box', 'Zestaw do wyboru')),
    el('p', {}, t('Read the bundle list for allowed versions. Set choices and a price before activation. Existing orders keep their terms.',
      'Odczytaj listę zestawów, aby poznać dostępne wersje. Przed aktywacją ustaw opcje i cenę. Dotychczasowe zamówienia zachowują swoje warunki.')),
    form, review, result);
}
