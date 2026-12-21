import { market } from '../../owned/market.config.ts';
import { isPolish } from '../../shared/locales.ts';
import type { ProductForm } from '../../shared/operator-catalogue-operation-schemas.ts';
import type { ActionResult } from '../../shared/api.ts';
import { actWithNewKey, browserIdentifierUnavailable, createBrowserIdentifier } from '../api.ts';
import type { PageContext } from '../context.ts';
import { button, el, renderValue } from '../dom.ts';
import { actionForm, field, refusal, type FieldSpec } from '../forms.ts';

export function productDraft(context: PageContext) {
  const operation = 'operator.catalogDrafts';
  const t = (en: string, pl: string) => isPolish(context.locale) ? pl : en;
  const target = field(context, { name: 'openDraft', label: 'catalogDraftId' });
  const result = el('div', { role: 'status' }), editor = el('div');
  const help = t('Open the draft by ID to check its latest revision before retrying.',
    'Przed ponowną próbą otwórz szkic po identyfikatorze i sprawdź jego ostatnią wersję.');
  const fixes: Record<string, string> = {
    starter_catalogue_media_invalid: t('Choose an existing file in /media/.', 'Wybierz istniejący plik w /media/.'),
    starter_catalogue_advanced_draft: t('Use the full draft editor below to keep all fields.',
      'Użyj pełnego edytora szkicu poniżej, aby zachować wszystkie pola.'),
    starter_catalogue_declaration_required: t('Ask the installer to check size choices and whole units.',
      'Poproś administratora o sprawdzenie rozmiarów i jednostek całkowitych.'),
    starter_catalogue_rules_required: t('Ask the installer to verify the catalogue rules.',
      'Poproś administratora o sprawdzenie reguł katalogu.'),
    duplicate_sku_code: t('Enter an unused SKU.', 'Podaj nieużywany kod SKU.'),
    release_draft_invalid: t('Check the indicated field and the GTIN check digit.',
      'Sprawdź wskazane pole i cyfrę kontrolną GTIN.'),
  };
  function problem(answer: Extract<ActionResult, { ok: false }>) {
    result.replaceChildren(refusal(context, answer.code, fixes[answer.code] ?? help),
      ...(answer.issues ? [renderValue(answer.issues)] : []));
  }
  async function open(id?: string) {
    if (panel.disabled || panel.querySelector('[aria-busy=true]')) return;
    panel.disabled = true;
    try {
      const response = await actWithNewKey(operation, { action: 'form', ...(id ? { draftId: id } : {}) });
      if (!response.ok) return problem(response);
      const draftId = id ?? createBrowserIdentifier();
      if (!draftId) return problem({ ok: false, code: browserIdentifierUnavailable });
      if (!('saved' in response.value) || response.value.saved?.draftId !== id)
        return problem({ ok: false, code: 'starter_response_invalid' });
      result.replaceChildren();
      show(draftId, response.value);
    } finally { panel.disabled = false; }
  }

  function show(draftId: string, form: ProductForm) {
    const { saved, type, sizes, units } = form;
    const values = saved?.fields, expectedRevision = saved?.revision ?? 0;
    target.control.value = draftId;
    editor.replaceChildren(el('p', {}, context.t('catalogDraftId'), ' ', el('code', {}, draftId), ' · ',
      saved ? t('Revision ', 'Wersja ') + expectedRevision : t('Unsaved', 'Niezapisany')));
    if (saved?.status === 'abandoned') {
      editor.append(el('p', {}, t('Draft abandoned', 'Szkic porzucony')));
      return;
    }
    const input = (name: string, label: string, value = '', maxLength = 240): FieldSpec =>
      ({ name, label: { label }, value, maxLength });
    const select = (name: 'size' | 'unit', label: string, choices: string[]): FieldSpec =>
      ({ ...input(name, label, values?.[name]), type: 'select',
        options: ['', ...choices].map(value => ({ value, text: value || t('Choose', 'Wybierz') })) });
    const fields = [
      ...(saved ? [] : [input('slug', t('Product URL slug', 'Fragment adresu produktu'), '', 64)]),
      input('sku', 'SKU', values?.sku, 160), select('size', t('Size', 'Rozmiar'), sizes),
      ...market.locales.flatMap(locale => [
        input('name-' + locale, t('Product name', 'Nazwa produktu') + ' (' + locale + ')', values?.name[locale], 500),
        input('variant-' + locale, t('Variant name', 'Nazwa wariantu') + ' (' + locale + ')', values?.variant[locale], 500),
      ]),
      input('issuer', t('GTIN issuer', 'Wystawca GTIN'), values?.issuer), input('gtin', 'GTIN', values?.gtin, 128),
      input('net', t('Net contents (whole units)', 'Zawartość netto (całe jednostki)'), values?.net, 40),
      select('unit', t('Unit', 'Jednostka'), units), input('grams', t('Gross weight (g)', 'Masa brutto (g)'), values?.grams, 40),
      input('mediaRef', t('Image path (/media/…)', 'Ścieżka obrazu (/media/…)'), values?.mediaRef),
      { ...input('taxClass', t('Tax category', 'Kategoria podatkowa'), saved ? 'default' : ''), type: 'select' as const,
        options: [{ value: '', text: t('Choose', 'Wybierz') }, { value: 'default',
          text: t('Use store default', 'Domyślna kategoria sklepu') + ' (' + context.config.purchase.tax.category + ')' }] },
      input('logisticsRef', t('Warehouse reference', 'Identyfikator magazynowy'), values?.logisticsRef),
    ];
    const pin = { draftId, expectedRevision };
    const refresh = () => queueMicrotask(() => { void open(draftId); });
    const persist = actionForm(context, { operation, fields, submit: { label: t('Save product draft', 'Zapisz szkic produktu') },
      async prepare(data) {
        result.replaceChildren();
        const localized = (key: string) => Object.fromEntries(market.locales.map(locale => [locale, data[key + '-' + locale]]));
        const build = await actWithNewKey(operation, { action: 'build', type, fields: {
          slug: values?.slug ?? data.slug, sku: data.sku, size: data.size, issuer: data.issuer, gtin: data.gtin,
          net: data.net, unit: data.unit, grams: data.grams, name: localized('name'), variant: localized('variant'),
          mediaRef: data.mediaRef, taxClass: data.taxClass === 'default' ? null : data.taxClass, logisticsRef: data.logisticsRef,
        } });
        if (!build.ok) { problem(build); return null; }
        return { ...pin, action: saved ? 'revise' : 'create', payload: build.value };
      },
      onSuccess: refresh,
      onFailure: () => result.replaceChildren(el('p', {}, help)),
      display: () => t('Draft saved', 'Szkic zapisany'),
    });
    persist.classList.add('form-grid');
    if (values) editor.append(el('p', {}, values.slug));
    editor.append(persist);
    if (!saved) return;
    editor.append(actionForm(context, { operation, submit: { label: t('Preview saved revision', 'Podgląd zapisanej wersji') },
      input: () => ({ ...pin, action: 'prepare' }) }),
    actionForm(context, { operation, submit: 'catalogDraftAbandon', input: () => ({ ...pin, action: 'abandon' }),
      onSuccess: refresh }));
  }

  const panel = el('fieldset', { id: 'product-draft' },
    el('legend', {}, t('First product variant', 'Pierwszy wariant produktu')),
    el('p', {}, t('Saving does not publish or add stock.', 'Zapisanie szkicu nie publikuje produktu ani nie zwiększa stanu magazynowego.')),
    button(t('New product', 'Nowy produkt'), () => open()), target.wrapper,
    button(t('Open product draft', 'Otwórz szkic produktu'), () => {
      if (target.control.reportValidity() && target.control.value.trim()) return open(target.control.value.trim());
    }, 'secondary'), result, editor);
  return panel;
}
