import { productSale } from './product-sale.ts';
import { market } from '../../owned/market.config.ts';
import { isPolish } from '../../shared/locales.ts';
import { productFields, type ProductForm } from '../../shared/operator-catalogue-operation-schemas.ts';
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
  const help = t('Find the product and check its latest revision before retrying.',
    'Przed ponowną próbą znajdź produkt i sprawdź jego ostatnią wersję.');
  const search = field(context, { name: 'productSearch', required: false,
    label: { label: t('Product name, slug or SKU', 'Nazwa produktu, fragment adresu lub SKU') } });
  const matches = el('div', { role: 'status' });
  const last = 'product-draft:' + context.config.id;
  const resume = button(t('Reopen last draft', 'Otwórz ostatni szkic'), () => open(lastId), 'secondary');
  let lastId: string | undefined;
  try { lastId = sessionStorage.getItem(last) || undefined; } catch { /* Search also works without storage. */ }
  resume.hidden = !lastId;

  async function find(afterDraftId?: string) {
    if (panel.disabled || panel.querySelector('[aria-busy=true]')) return;
    panel.disabled = true;
    const query = search.control.value.trim().toLowerCase();
    result.replaceChildren();
    matches.replaceChildren();
    try {
      const response = await actWithNewKey(operation, { afterDraftId, productDetails: true });
      if (!response.ok) {
        if (response.code === 'operator_required') editor.replaceChildren();
        return problem(response);
      }
      if (!('page' in response.value) || !response.value.products)
        return problem({ ok: false, code: 'starter_response_invalid' });
      const { products, page: { nextCursor } } = response.value;
      for (const { draftId, slug, name, skus } of products) {
        if (![slug, ...Object.values(name), ...skus].some(value => value.toLowerCase().includes(query))) continue;
        matches.append(button([name[context.locale], slug, ...skus].join(' · '), () => open(draftId), 'secondary'));
      }
      if (!matches.childElementCount) matches.append(t('No matching drafts on this page.', 'Brak pasujących szkiców na tej stronie.'));
      if (nextCursor) matches.append(button(t('Next page', 'Następna strona'), () => find(nextCursor)));
    } finally { panel.disabled = false; }
  }
  search.control.addEventListener('input', () => matches.replaceChildren());
  const fixes: Record<string, string> = {
    starter_catalogue_media_invalid: t('Choose an existing file in /media/.', 'Wybierz istniejący plik w /media/.'),
    starter_catalogue_advanced_draft: t('Use the full draft editor below to keep all fields.',
      'Użyj pełnego edytora szkicu poniżej, aby zachować wszystkie pola.'),
    starter_catalogue_declaration_required: t('Ask the installer to check size choices and whole units.',
      'Poproś administratora o sprawdzenie rozmiarów i jednostek całkowitych.'),
    starter_catalogue_rules_required: t('Ask the installer to verify the catalogue rules.',
      'Poproś administratora o sprawdzenie reguł katalogu.'),
    duplicate_combination: t('Choose a different size.', 'Wybierz inny rozmiar.'),
    catalog_publication_v3_compile_identifier_conflict: t('Use a distinct GTIN.', 'Wprowadź inny GTIN.'),
    catalog_publication_integral_grams_required: t('Choose openlup:g and enter a net weight of 1 to 2147483647 whole grams.',
      'Wybierz openlup:g i podaj masę netto w pełnych gramach od 1 do 2147483647.'),
    catalog_publication_gross_below_net: t('Enter a gross weight at least as large as the net weight.',
      'Podaj masę brutto co najmniej równą masie netto.'),
    duplicate_sku_code: t('Enter an unused SKU.', 'Podaj nieużywany kod SKU.'),
    draft_not_found: help,
    starter_catalogue_read_unavailable: t('Retry the SKU check.', 'Ponów sprawdzanie kodu SKU.'),
    starter_catalogue_media_unavailable: t('Retry the image check.', 'Ponów sprawdzanie obrazu.'),
    release_draft_invalid: t('Check the indicated field and the GTIN check digit.',
      'Sprawdź wskazane pole i cyfrę kontrolną GTIN.'),
  };
  function problem(answer: Extract<ActionResult, { ok: false }>) {
    result.replaceChildren(refusal(context, answer.code, fixes[answer.code] ?? answer.fix),
      ...(answer.issues ? [renderValue(answer.issues)] : []));
  }
  async function open(id?: string) {
    if (panel.disabled || panel.querySelector('[aria-busy=true]')) return;
    panel.disabled = true;
    editor.replaceChildren();
    matches.replaceChildren();
    try {
      const response = await actWithNewKey(operation, { action: 'form', ...(id ? { draftId: id } : {}) });
      if (!response.ok) return problem(response);
      const draftId = id ?? createBrowserIdentifier();
      if (!draftId) return problem({ ok: false, code: browserIdentifierUnavailable });
      if (!('saved' in response.value) || response.value.saved?.draftId !== id)
        return problem({ ok: false, code: 'starter_response_invalid' });
      result.replaceChildren();
      if (id) {
        lastId = id;
        resume.hidden = false;
        try { sessionStorage.setItem(last, id); } catch { /* Reopen still works on this page. */ }
      }
      show(draftId, response.value);
    } finally { panel.disabled = false; }
  }

  function show(draftId: string, form: ProductForm, add = false) {
    const { saved, type, sizes, units } = form;
    const primary = saved?.skus[0]?.fields;
    const values = add ? saved?.skus[1]?.fields : saved?.fields, expectedRevision = saved?.revision ?? 0;
    target.control.value = draftId;
    editor.replaceChildren(el('h3', {}, saved ? saved.fields.name[context.locale] + ' · ' +
      t('Revision ', 'Wersja ') + expectedRevision : t('Unsaved', 'Niezapisany')));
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
      input('sku', 'SKU', values?.sku, 160), select('size', t('Size', 'Rozmiar'), sizes.filter(value => !add || value !== primary?.size)),
      ...(add ? [input('variant', t('Variant name (all languages)', 'Nazwa wariantu (wszystkie języki)'), values?.variant[market.defaultLocale], 500)] : market.locales.flatMap(locale => [
        input('name-' + locale, t('Product name', 'Nazwa produktu') + ' (' + locale + ')', values?.name[locale], 500),
        input('variant-' + locale, t('Variant name', 'Nazwa wariantu') + ' (' + locale + ')', values?.variant[locale], 500),
      ])),
      input('issuer', t('GTIN issuer', 'Wystawca GTIN'), values?.issuer), input('gtin', 'GTIN', values?.gtin, 128),
      input('net', t('Net contents (whole units)', 'Zawartość netto (całe jednostki)'), values?.net, 40),
      select('unit', t('Unit', 'Jednostka'), units.filter(unit => !add || unit === 'openlup:g')),
      input('grams', t('Gross weight (g)', 'Masa brutto (g)'), values?.grams, 40),
      ...(add ? [] : [input('mediaRef', t('Image path (/media/…)', 'Ścieżka obrazu (/media/…)'), values?.mediaRef),
      { ...input('taxClass', t('Tax category', 'Kategoria podatkowa'), saved ? 'default' : ''), type: 'select' as const,
        options: [{ value: '', text: t('Choose', 'Wybierz') }, { value: 'default',
          text: t('Use store default', 'Domyślna kategoria sklepu') + ' (' + context.config.purchase.tax.category + ')' }] }]),
      input('logisticsRef', t('Warehouse reference', 'Identyfikator magazynowy'), values?.logisticsRef),
    ];
    const whole = t('Enter a positive whole number without leading zeros.', 'Podaj dodatnią liczbę całkowitą bez zer na początku.');
    const hints: Record<string, string> = {
      sku: t('Use letters A–Z, digits or . _ : - without spaces.', 'Użyj liter A–Z, cyfr lub . _ : - bez spacji.'),
      slug: t('Start with a lowercase letter or digit. Only a–z, digits, _ and - are allowed.',
        'Zacznij od małej litery lub cyfry. Dozwolone są litery a–z, cyfry, _ i -.'),
      gtin: t('Check the digits and GTIN checksum.', 'Sprawdź cyfry i sumę kontrolną GTIN.'),
      net: whole, grams: whole,
    };
    const pin = { draftId, expectedRevision };
    let refused = false;
    const refresh = () => queueMicrotask(() => { void open(draftId); });
    const persist = actionForm(context, { operation, fields, submit: { label: add ? t('Save new size', 'Zapisz nowy rozmiar') : t('Save product draft', 'Zapisz szkic produktu') },
      async prepare(data) {
        result.replaceChildren();
        const localized = (key: string) => Object.fromEntries(market.locales.map(locale => [locale, data[key + '-' + locale]]));
        refused = false;
        const parsed = productFields.safeParse({
          slug: saved?.fields.slug ?? data.slug, sku: data.sku, size: data.size, issuer: data.issuer, gtin: data.gtin,
          net: data.net, unit: data.unit, grams: data.grams, name: add ? saved?.fields.name : localized('name'),
          variant: add ? Object.fromEntries(market.locales.map(key => [key, data.variant])) : localized('variant'),
          mediaRef: add ? saved?.fields.mediaRef : data.mediaRef, taxClass: add || data.taxClass === 'default' ? null : data.taxClass, logisticsRef: data.logisticsRef,
        });
        if (!parsed.success) {
          const key = parsed.error.issues[0]!.path.join('-');
          const label = fields.find(row => row.name === key)?.label;
          result.replaceChildren(el('p', {}, typeof label === 'object' ? label.label : key, ' · ',
            hints[key] ?? t('Enter a value.', 'Wpisz wartość.')));
          return null;
        }
        const build = await actWithNewKey(operation, add
          ? { ...pin, action: 'successor', change: { kind: 'add', fields: parsed.data } }
          : { action: 'build', type, fields: parsed.data });
        if (!build.ok) { problem(build); return null; }
        return { ...pin, action: saved ? 'revise' : 'create', payload: build.value };
      },
      onSuccess: refresh,
      onRefusal: () => { refused = true; },
      onFailure: code => {
        const hint = !refused || code === 'catalog_revision_conflict' ? help : fixes[code];
        result.replaceChildren(...(hint ? [el('p', {}, hint)] : []));
      },
      display: () => t('Draft saved', 'Szkic zapisany'),
    });
    persist.classList.add('form-grid');
    if (values) editor.append(el('p', {}, values.slug));
    if (add && primary) {
      if (values) persist.querySelector('input[name=sku]')?.setAttribute('readonly', '');
      editor.append(el('p', {}, primary.name[context.locale], ' · ', primary.mediaRef, ' · ', primary.sku),
        persist, button(t('Cancel', 'Anuluj'), () => show(draftId, form)));
      return;
    }
    if (!saved || saved.stage === 'release') editor.append(persist);
    if (!saved) return;
    editor.append(productSale(context, saved, refresh, () => show(draftId, form, true)));
    editor.append(actionForm(context, { operation, submit: { label: t('Preview saved revision', 'Podgląd zapisanej wersji') },
      input: () => ({ ...pin, action: 'prepare' }) }),
    actionForm(context, { operation, submit: 'catalogDraftAbandon', input: () => ({ ...pin, action: 'abandon' }),
      onSuccess: refresh }));
  }

  const panel = el('fieldset', { id: 'product-draft' },
    el('legend', {}, t('Simple product editor', 'Prosty edytor produktu')),
    el('p', {}, t('Saving does not publish or add stock.', 'Zapisanie szkicu nie publikuje produktu ani nie zwiększa stanu magazynowego.')),
    button(t('New product', 'Nowy produkt'), () => open()), resume, search.wrapper,
    button(t('Find drafts', 'Znajdź szkice'), () => find()), matches,
    el('details', {}, el('summary', {}, t('Open by ID', 'Otwórz po identyfikatorze')), target.wrapper,
      button(t('Open product draft', 'Otwórz szkic produktu'), () => {
        if (target.control.reportValidity() && target.control.value.trim()) return open(target.control.value.trim());
      }, 'secondary')), result, editor);
  return panel;
}
