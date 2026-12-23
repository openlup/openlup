import { benefitRestriction } from '../../shared/offer.ts';
import { isPolish } from '../../shared/locales.ts';
import { benefitInput, publicationWire } from '../../shared/operator-catalogue-operation-schemas.ts';
import { act, actWithNewKey, uncertainAction } from '../api.ts';
import type { PageContext } from '../context.ts';
import { button, el } from '../dom.ts';
import { refusal } from '../forms.ts';

export function benefitPreview(data: FormData) {
  // A datetime-local field has no offset. Never apply the operator's device time zone.
  const instant = (name: string) => {
    const ms = Date.parse(String(data.get(name)) + 'Z');
    return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
  };
  const benefit = data.get('benefit'), change = data.get('change');
  return benefitInput.safeParse({ action: 'benefit-preview', benefit, change,
    sku: data.get('sku'), quantity: Number(data.get('quantity')),
    ...(change === 'schedule' && { validFrom: instant('validFrom'), validTo: instant('validTo'),
      ...(benefit === 'coupon' && { coupon: { code: String(data.get('code') ?? '').trim().toUpperCase(),
        percent: Number(data.get('percent')), limit: Number(data.get('limit')) } }) }) });
}

export function benefits(context: PageContext) {
  const { config, money } = context;
  if (benefitRestriction(config, 'coupon')) return null;
  const t = (en: string, pl: string) => isPolish(context.locale) ? pl : en;
  const operation = 'operator.catalogPublication';
  const label = (name: string, control: HTMLElement) => el('label', { class: 'field' }, name, control);
  const option = (value: string, name: string) => el('option', { value }, name);
  const benefit = el('select', { name: 'benefit' },
    !benefitRestriction(config, 'intro') && option('intro', t('First subscription', 'Pierwsza subskrypcja')),
    option('coupon', t('One-time order code', 'Kod na zakup jednorazowy')));
  const change = el('select', { name: 'change' },
    option('schedule', t('Schedule', 'Zaplanuj')), option('withdraw', t('Withdraw now', 'Wycofaj teraz')));
  const sku = el('select', { name: 'sku', required: true });
  const number = (name: string, max: number, value?: number) => el('input', { name, type: 'number', required: true, min: value ?? 1, max, value });
  const date = (name: string) => el('input', { name, type: 'datetime-local', required: true });
  const expires = el('p');
  const windowFields = el('fieldset', {},
    el('legend', {}, t('Period in UTC', 'Okres w UTC')),
    label(t('Start (inclusive)', 'Początek (włącznie)'), date('validFrom')),
    label(t('End', 'Koniec'), date('validTo')), expires);
  const coupon = el('fieldset', {}, el('legend', {}, t('Exclusive whole-order discount', 'Rabat na całe zamówienie bez łączenia promocji')),
    label(t('Code', 'Kod'), el('input', { name: 'code', required: true, maxlength: 32 })),
    label(t('Discount (%)', 'Rabat (%)'), number('percent', 99)),
    label(t('Total use limit', 'Łączny limit użyć'), number('limit', 999999999)));
  const controls = el('fieldset', {}, el('legend', {}, t('Offer', 'Oferta')),
    label(t('Benefit', 'Promocja'), benefit), label(t('Action', 'Czynność'), change), windowFields, coupon,
    label(t('Sample SKU', 'Przykładowy SKU'), sku),
    label(t('Sample quantity', 'Przykładowa liczba sztuk'), number('quantity', config.offer.maxUnits, config.offer.minUnits)),
    el('button', { type: 'submit', 'data-testid': 'benefit-preview' }, t('Preview', 'Podgląd')));
  for (const section of [controls, windowFields, coupon]) section.style.minWidth = '0';
  const form = el('form', { class: 'action-form' }, controls);
  const review = el('div', { 'data-testid': 'benefit-review' });
  review.style.overflowWrap = 'anywhere';
  const status = el('div', { role: 'status', 'data-testid': 'benefit-status' });
  const clear = () => { review.replaceChildren(); status.replaceChildren(); };
  function update() {
    const intro = benefit.value === 'intro';
    windowFields.hidden = windowFields.disabled = change.value === 'withdraw';
    coupon.hidden = coupon.disabled = windowFields.hidden || intro;
    expires.textContent = intro ? t('The offer ends exactly at the end time.', 'O podanej godzinie końcowej promocja już nie obowiązuje.')
      : t('The code still works at the end instant.', 'Kod obowiązuje do czasu końcowego włącznie.');
    const previous = sku.value;
    sku.replaceChildren(...config.offer.products.filter(item => item.permittedPurchaseModes.includes(intro ? 'subscription' : 'one_time'))
      .map(item => option(item.sku, item.sku)));
    if (Array.from(sku.options).some(item => item.value === previous)) sku.value = previous;
  }
  update();
  form.addEventListener('input', clear);
  form.addEventListener('change', event => { clear(); if (event.target === benefit || event.target === change) update(); });
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (controls.disabled) return;
    clear();
    const input = benefitPreview(new FormData(form));
    if (!input.success) {
      status.textContent = t('Check the UTC period and offer fields.', 'Sprawdź okres UTC i pola oferty.');
      return;
    }
    const request = input.data;
    controls.disabled = true;
    const answer = await actWithNewKey(operation, request);
    controls.disabled = false;
    if (!answer.ok) return status.replaceChildren(refusal(context, answer.code, answer.fix));
    const parsed = publicationWire(request).safeParse(answer.value);
    if (!parsed.success || !('sample' in parsed.data) || parsed.data.sample?.currency !== config.market.currency)
      return status.replaceChildren(refusal(context, 'starter_response_invalid'));
    const { reviewKey, sample, revision } = parsed.data;
    const confirmed = el('input', { type: 'checkbox', 'data-testid': 'benefit-confirm' });
    const commit = { ...request, action: 'benefit-apply' as const, reviewKey };
    const apply = button(t('Apply', 'Zatwierdź'), async () => {
      if (apply.disabled || !confirmed.checked) return;
      apply.disabled = controls.disabled = confirmed.disabled = true;
      const result = await act(operation, commit, reviewKey);
      const receipt = result.ok && publicationWire(commit).safeParse(result.value);
      if (uncertainAction(result) || (result.ok && !(receipt && receipt.success && 'revision' in receipt.data && receipt.data.revision === revision))) {
        status.textContent = t('Outcome unknown. Retry this confirmation to recover the receipt.',
          'Wynik jest nieznany. Ponów to samo zatwierdzenie, aby odzyskać potwierdzenie.');
        apply.textContent = t('Retry confirmation', 'Ponów zatwierdzenie');
        apply.disabled = false;
        return;
      }
      review.replaceChildren();
      controls.disabled = false;
      if (!result.ok) return status.replaceChildren(refusal(context, result.code,
        result.fix ?? t('Review the offer again.', 'Sprawdź ofertę ponownie.')));
      status.textContent = t('Saved revision ', 'Zapisano wersję ') + revision;
    });
    apply.dataset.testid = 'benefit-apply';
    apply.disabled = true;
    confirmed.addEventListener('change', () => { apply.disabled = !confirmed.checked; });
    const intro = request.benefit === 'intro';
    review.replaceChildren(el('div', {}, el('h3', {}, benefit.selectedOptions[0]!.text, ' · ', change.selectedOptions[0]!.text, ' · ', revision),
      request.validFrom && el('p', {}, request.validFrom, ' — ', request.validTo),
      request.coupon && el('p', {}, request.coupon.code, ' · ', request.coupon.percent, '% · ', t('Total use limit ', 'Łączny limit użyć '), request.coupon.limit),
      el('p', {}, t('This affects all eligible orders. Sample only', 'Zmiana obejmuje wszystkie kwalifikujące się zamówienia. Przykład'),
        ' · ', sample.quantity, ' × ', sample.sku, ' · ', sample.currency),
      intro && el('p', {}, t('Interval in days ', 'Cykl w dniach '), config.offer.defaultCadenceDays),
      el('p', {}, t('Base price per unit ', 'Cena bazowa za sztukę '), money(sample.baseMinor), ' · ', t('Order total ', 'Suma zamówienia '), money(sample.totalMinor)),
      sample.nextMinor !== null && el('p', {}, t('Next payment ', 'Następna płatność '), money(sample.nextMinor)),
      sample.regularMinor !== null && el('p', {}, t('Regular payment ', 'Regularna płatność '), money(sample.regularMinor)),
      el('label', { class: 'checkbox-field' }, confirmed, t('I reviewed this change', 'Potwierdzam sprawdzenie zmiany')), apply));
  });
  return el('section', { class: 'panel', id: 'benefits' }, el('h2', {}, t('Promotions', 'Promocje')), form, review, status);
}
