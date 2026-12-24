import { act, actWithNewKey, uncertainAction, type OperationValue } from '../api.ts';
import { button, el } from '../dom.ts';
import { isPolish } from '../../shared/locales.ts';
import { recurringCheckoutChoices } from '../../shared/offer.ts';
import type { PageContext } from '../context.ts';

const publication = 'operator.catalogPublication';
type Preview = Extract<OperationValue<typeof publication>, { priceSetup: object }>;
type Impact = NonNullable<Preview['impact']>;
type Amounts = NonNullable<Impact['before']>;
type Translate = (en: string, pl: string) => string;

// Match the native pricing refusals exactly. The guard checks the store's history across SKUs.
export function orderPriceRemedy(t: Translate, code: string) {
  switch (code) {
    case 'native_order_guard_unverified':
      return t('Ask the order team to compare recent orders with the original quotes and checkout receipts.',
        'Poproś zespół obsługi zamówień o porównanie ostatnich zamówień z pierwotnymi wycenami i potwierdzeniami zakupu.');
    case 'native_order_admission_unverified':
      return t('Ask the order team to check the original checkout records for proof that orders were accepted.',
        'Poproś zespół obsługi zamówień o sprawdzenie potwierdzeń przyjęcia zamówień z chwili zakupu.');
    case 'native_order_claim_guard_unverified':
      return t('Ask the order team and the promotions team to verify how discounts were reserved and redeemed.',
        'Poproś zespoły obsługi zamówień i promocji o sprawdzenie rezerwacji i wykorzystania rabatów.');
    case 'native_order_policy_pair_unverified':
      return t('Ask the order team to check the offer policy and promotion engine versions saved with each quote.',
        'Poproś zespół obsługi zamówień o sprawdzenie wersji zasad oferty i mechanizmu promocji zapisanych w wycenach.');
    case 'native_order_domain_unverified':
      return t('Ask the order team to compare order amounts and currencies with the original quotes.',
        'Poproś zespół obsługi zamówień o porównanie kwot i walut zamówień z pierwotnymi wycenami.');
    case 'native_order_unverified':
      return t('Ask the order team to check the order history against the original checkout records.',
        'Poproś zespół obsługi zamówień o porównanie historii zamówień z pierwotnymi potwierdzeniami zakupu.');
  }
}

function comparison(t: Translate, before: Amounts, after: Amounts, recurringMinimum: number | null, config: PageContext['config']) {
  const delta = (a: number, b: number) => (b > a ? '+' : '') + (b - a);
  const change = (a: number, b: number) => el('dd', {}, a, ' → ', b, ' (', delta(a, b), ')');
  const current = before.recurring + before.shipping28;
  function scenario(label: string, amount: Amounts, days: 28 | 56) {
    const debit = days === 28 ? amount.recurring + amount.shipping28 : 2 * amount.recurring + amount.shipping56;
    const total = days === 28 ? 2 * debit : debit;
    return [el('dt', {}, label), el('dd', {},
      el('div', {}, t('Per debit', 'Za płatność'), ' ', debit, ' (', delta(current, debit), ')'),
      el('div', {}, t('56 days', '56 dni'), ' ', total, ' (', delta(2 * current, total), ')'))];
  }
  const prices = el('dl', { class: 'response-fields' },
    el('dt', {}, t('One-time purchase', 'Zakup jednorazowy')), change(before.base, after.base));
  const result = el('div', {}, el('h4', {}, recurringMinimum !== null
    ? t('New one-time purchases and new subscriptions', 'Nowe zakupy jednorazowe i nowe subskrypcje')
    : t('New one-time purchases only', 'Tylko nowe zakupy jednorazowe')), prices);
  if (recurringMinimum === null) return result;
  prices.append(el('dt', {}, t('Recurring discount after rounding', 'Rabat subskrypcyjny po zaokrągleniu')),
    change(before.base - before.recurring, after.base - after.recurring),
    el('dt', {}, t('Derived recurring price', 'Wyliczona cena subskrypcyjna')), change(before.recurring, after.recurring));
  const plan = config.subscriptionOffers.classic;
  const { cadenceDays, maxQuantity } = recurringCheckoutChoices(config);
  if (!cadenceDays.includes(28) || !cadenceDays.includes(56) || maxQuantity < 2
    || Math.max(recurringMinimum, config.offer.minUnits, plan.checkoutMinimumBaseUnits ?? plan.minimumBaseUnits) !== 1) return result;
  prices.append(el('dt', {}, t('Shipping for one unit', 'Dostawa jednej sztuki')), change(before.shipping28, after.shipping28),
    el('dt', {}, t('Shipping for two units', 'Dostawa dwóch sztuk')), change(before.shipping56, after.shipping56));
  result.append(
    el('h4', {}, t('Recurring example for two units over 56 days', 'Przykład subskrypcji na dwie sztuki w ciągu 56 dni')),
    el('p', {}, t('One unit every 28 days means two payments. Two units every 56 days means one. Changes in parentheses compare each option with the first row.',
      'Jedna sztuka co 28 dni oznacza dwie płatności. Dwie sztuki co 56 dni oznaczają jedną. Zmiany w nawiasach odnoszą się do pierwszego wiersza.')),
    el('dl', { class: 'response-fields' },
      ...scenario(t('Current · 28 days', 'Obecna cena · 28 dni'), before, 28),
      ...scenario(t('Price only · 28 days', 'Tylko cena · 28 dni'), after, 28),
      ...scenario(t('Cadence only · 56 days', 'Tylko cykl · 56 dni'), before, 56),
      ...scenario(t('Both · 56 days', 'Obie zmiany · 56 dni'), after, 56)),
    el('p', {}, t('Example with any tax included and no promotions. Additional tax and promotional discounts stay at zero. Changing the price does not enable subscriptions or change delivery frequency.',
      'Ewentualny podatek jest wliczony w cenę. Dodatkowy podatek i rabaty promocyjne wynoszą zero w każdym przykładzie. Zmiana ceny nie włącza subskrypcji ani nie zmienia częstotliwości dostaw.')));
  return result;
}

function agreements(t: Translate, impact: Impact) {
  return el('div', {},
    el('h4', {}, t('Existing agreements for this SKU', 'Obecne umowy dla tego SKU')),
    el('p', {}, t('Included', 'Objęte zmianą'), ' ', impact.included, ' · ', t('Excluded', 'Wyłączone'), ' ', impact.excluded,
      ' · ', t('Unresolved', 'Nierozstrzygnięte'), ' ', impact.unresolved),
    el('p', {}, t('Active', 'Aktywne'), ' ', impact.active, ' · ', t('Paused', 'Wstrzymane'), ' ', impact.paused,
      ' · ', t('Edited', 'Edytowane'), ' ', impact.edited, ' · ', t('Locked', 'Zablokowane'), ' ', impact.locked,
      ' · ', t('Pending payment', 'Płatność w toku'), ' ', impact.pending, ' · ', t('Failed payment', 'Nieudana płatność'), ' ', impact.failed),
    el('p', {}, t('No agreements will migrate. Accepted orders, agreed terms, locked charges and payment retries keep their original amounts and references.',
      'Umowy pozostaną bez zmian. Przyjęte zamówienia, uzgodnione warunki, zablokowane płatności i ich ponowienia zachowają pierwotne kwoty i identyfikatory.')));
}

export async function reviewPrice(code: string, variantId: string, config: PageContext['config'], t: Translate, panel: HTMLElement,
  next: (label: string, run: () => Promise<void>) => void, back: () => Promise<void>,
  backLabel = t('Back to sizes', 'Wróć do rozmiarów')) {
  const heading = el('h3', {}, t('Change price', 'Zmień cenę'), ' · ', code);
  const details = el('div'), status = el('p', { role: 'status' });
  const again = () => reviewPrice(code, variantId, config, t, panel, next, back, backLabel);
  const cancel = () => next(backLabel, back);
  function restart(reason: string) {
    status.textContent = reason;
    panel.replaceChildren(heading, details, status);
    next(t('Review again', 'Sprawdź ponownie'), again);
    cancel();
  }
  const stale = t('Review the current price, policy and agreements again before confirming.',
    'Przed zatwierdzeniem ponownie sprawdź bieżącą cenę, zasady i umowy.');
  const recheck = t('Change recorded. Check the current entry again.', 'Zapisano zmianę. Sprawdź ponownie bieżący wpis.');
  function blocked(reason: string, recorded = false) {
    const remedy = orderPriceRemedy(t, reason);
    if (!remedy) return restart(recorded ? recheck : reason + ' · ' + stale);
    const outcome = recorded ? t('Change recorded. Price check blocked.', 'Zapisano zmianę. Weryfikacja ceny jest zablokowana.')
      : t('Price change blocked.', 'Zmiana ceny jest zablokowana.');
    restart([outcome, t('The store could not verify order history.', 'Nie udało się zweryfikować historii zamówień.'),
      remedy, t('After verification, choose Review again.', 'Po weryfikacji wybierz Sprawdź ponownie.'), reason].join(' · '));
  }
  panel.replaceChildren(heading);
  const target = await actWithNewKey(publication, { action: 'price-target' });
  if (!target.ok) return restart(target.code);
  if (!('policy' in target.value)) return restart(stale);
  const { priceListId, policy, currency } = target.value;
  const query = { priceListId, variantId };

  async function preview(unitPriceMinor?: number, previousId?: string) {
    const result = await actWithNewKey(publication, { action: 'price-preview', ...query, impact: true, productDetails: true,
      ...(unitPriceMinor === undefined ? {} : { unitPriceMinor }) });
    if (!result.ok) return blocked(result.code);
    if (!('priceSetup' in result.value) || !result.value.impact || result.value.currency !== currency
      || !result.value.listEffective) return restart(stale);
    const { priceSetup, impact, priceListName } = result.value;
    const { current, subscription } = priceSetup;
    const { scheduled, before, after, reviewKey, recurringMinimum } = impact;
    if (recurringMinimum === undefined || !current || priceSetup.currentCount !== 1 || !priceSetup.inGate
      || subscription.kind !== 'derived' || subscription.revisionId !== policy.revisionId
      || subscription.discountBps !== policy.discountBps || subscription.roundingQuantumMinor !== policy.roundingQuantumMinor)
      return restart(stale);
    details.replaceChildren(
      el('p', {}, currency, ' · ', t('Gross amounts in minor units', 'Kwoty brutto w najmniejszych jednostkach'),
        ' · ', t('Price list', 'Cennik'), ' ', priceListName ?? priceListId),
      el('p', {}, t('Current price', 'Obecna cena'), ' ', current.unitPriceMinor, ' · ', t('Effective from', 'Obowiązuje od'),
        ' ', current.validFrom),
      el('details', {}, el('summary', {}, t('Price details', 'Szczegóły ceny')),
        el('p', {}, t('Price list', 'Cennik'), ' ', priceListId, ' · ', t('Expected entry', 'Oczekiwany wpis'), ' ', current.entryId),
        el('p', {}, t('Recurring policy', 'Zasady subskrypcji'), ' ', policy.revisionId, ' · ', t('Discount', 'Rabat'),
          ' ', policy.discountBps / 100, '% · ', t('Round down to a multiple of', 'Zaokrąglenie w dół do wielokrotności'),
          ' ', policy.roundingQuantumMinor)),
      el('p', {}, t('Checked at', 'Sprawdzono'), ' ', impact.observedAt));
    if (priceSetup.hasPending || scheduled) {
      if (scheduled) details.append(el('p', {}, t('Next price', 'Następna cena'), ' ', scheduled.unitPriceMinor, ' · ', scheduled.validFrom));
      return restart(t('A scheduled price change blocks this update.', 'Zaplanowana zmiana ceny blokuje tę operację.'));
    }
    details.append(el('p', {}, t('No pending price changes.', 'Brak zaplanowanych zmian ceny.')));
    panel.replaceChildren(heading, details, status);
    if (unitPriceMinor === undefined) {
      const amount = el('input', { type: 'number', name: 'unitPriceMinor', min: 1, max: 2147483647, step: 1, required: true });
      panel.append(el('label', { class: 'field' }, t('New gross price in minor units', 'Nowa cena brutto w najmniejszych jednostkach'),
        ' · ', currency, amount));
      next(t('Preview price change', 'Sprawdź zmianę ceny'), async () => {
        const value = amount.valueAsNumber;
        if (!Number.isInteger(value) || value <= 0 || value > 2147483647 || value === current.unitPriceMinor) {
          status.textContent = t('Enter a different positive whole amount up to 2147483647.',
            'Podaj inną dodatnią kwotę całkowitą do 2147483647.');
          return;
        }
        status.textContent = '';
        await preview(value, current.entryId);
      });
      cancel();
      return;
    }
    if (previousId !== current.entryId || before?.base !== current.unitPriceMinor || after?.base !== unitPriceMinor
      || priceSetup.proposed?.unitPriceMinor !== unitPriceMinor) return restart(stale);
    details.append(comparison(t, before, after, recurringMinimum, config), agreements(t, impact),
      el('p', { class: 'notice' }, t('The price takes effect on confirmation for new purchases. Buyers must reconfirm changed totals. To reverse it, review another price change.',
        'Po zatwierdzeniu cena obowiązuje przy nowych zakupach. Kupujący muszą ponownie potwierdzić zmienioną kwotę. Aby przywrócić cenę, zatwierdź kolejną zmianę.')));
    if (after.recurring <= 0) return restart(t('Choose a higher price so the rounded recurring price is positive.',
      'Wybierz wyższą cenę, aby po zaokrągleniu cena subskrypcyjna była dodatnia.'));
    if (!reviewKey) return restart([stale, ...priceSetup.proposed.readiness.reasons].join(' · '));
    const expected = { entryId: current.entryId, unitPriceMinor: current.unitPriceMinor };
    const confirm = async () => {
      const applied = await act(publication, { action: 'price-apply', ...query, unitPriceMinor, expected,
        policyRevisionId: policy.revisionId, reviewed: true }, reviewKey);
      if (!applied.ok && !uncertainAction(applied)) return blocked(applied.code);
      if (!applied.ok || !applied.value || !('currency' in applied.value) || !('receipt' in applied.value)
        || applied.value.currency !== currency || applied.value.receipt?.commandKey !== reviewKey
        || applied.value.receipt.previous?.entryId !== expected.entryId || applied.value.receipt.current?.unitPriceMinor !== unitPriceMinor) {
        status.textContent = t('Outcome unknown. Retry the same confirmation to recover its receipt.',
          'Wynik nieznany. Ponów to samo zatwierdzenie, aby odzyskać potwierdzenie.');
        panel.replaceChildren(heading, details, status);
        next(t('Retry confirmation', 'Ponów zatwierdzenie'), confirm);
        return;
      }
      const { receipt } = applied.value;
      details.replaceChildren();
      const check = await actWithNewKey(publication, { action: 'price-preview', ...query });
      if (!check.ok) return blocked(check.code, true);
      const readback = 'priceSetup' in check.value && check.value.currency === currency
        && check.value.listEffective ? check.value.priceSetup : null;
      if (readback?.currentCount !== 1 || readback.current?.entryId !== receipt.current.entryId
        || readback.current.unitPriceMinor !== unitPriceMinor || readback.current.validFrom !== receipt.current.validFrom)
        return restart(recheck);
      details.replaceChildren(el('p', {}, priceListName ?? priceListId, ' · ', currency, ' · ',
        expected.unitPriceMinor, ' → ', unitPriceMinor, ' · ', readback.current.validFrom),
        el('details', {}, el('summary', {}, t('Price entry', 'Wpis w cenniku')), readback.current.entryId));
      restart(t('Price updated', 'Cena zmieniona'));
    };
    next(t('Confirm price change', 'Zatwierdź zmianę ceny'), confirm);
    next(t('Review again', 'Sprawdź ponownie'), again);
    cancel();
  }
  await preview();
}

/** Every SKU of the storefront, also the ones that the store was installed with and that have no draft. */
export function productPrices(context: PageContext): HTMLElement {
  const t: Translate = (en, pl) => isPolish(context.locale) ? pl : en;
  const area = el('fieldset', { id: 'prices' }), body = el('div'), status = el('p', { role: 'status' });
  const next = (label: string, run: () => Promise<void>, container: HTMLElement) => container.append(button(label, async () => {
    if (area.disabled) return;
    area.disabled = true;
    status.textContent = '';
    try { await run(); }
    catch { status.textContent = 'starter_response_invalid'; }
    finally { area.disabled = false; }
  }));
  async function list() {
    body.replaceChildren();
    const response = await actWithNewKey('operator.catalogStockList', {});
    if (!response.ok) { status.textContent = response.code; return; }
    for (const { sku, variantId } of response.value.items) {
      if (variantId) next(t('Change price', 'Zmień cenę') + ' · ' + sku, async () => {
        const panel = el('section', { 'data-price-review': sku });
        body.replaceChildren(panel);
        await reviewPrice(sku, variantId, context.config, t, panel, (label, run) => next(label, run, panel), list,
          t('Back to products', 'Wróć do produktów'));
      }, body);
    }
    if (!body.childElementCount) status.textContent = response.value.items.length
      ? t('Prices cannot be changed on this host.', 'Na tym hoście nie można zmieniać cen.')
      : t('No product is on sale.', 'Żaden produkt nie jest w sprzedaży.');
  }
  area.append(el('legend', {}, t('Prices of products on sale', 'Ceny produktów w sprzedaży')));
  next(t('Show products', 'Pokaż produkty'), list, area);
  area.append(body, status);
  return area;
}
