import type { ProductChange, ProductForm } from '../../shared/operator-catalogue-operation-schemas.ts';
import { recurringTemplateVersion } from '../../shared/subscription-offer.ts';
import { recurringCheckoutChoices } from '../../shared/offer.ts';
import { isPolish } from '../../shared/locales.ts';
import { act, actWithNewKey, createBrowserIdentifier } from '../api.ts';
import type { PageContext } from '../context.ts';
import { routes } from '../../shared/routes.ts';
import { button, el, link } from '../dom.ts';
import { orderPriceRemedy, reviewPrice } from './product-price.ts';
import type { OperationValue } from '../../shared/operation-types.ts';

const publication = 'operator.catalogPublication', drafts = 'operator.catalogDrafts';
type Current = Extract<OperationValue<typeof publication>, { outcome: 'found'; head: object }>;
type Price = { priceListId: string; entryId: string; unitPriceMinor: number; policyRevisionId: string };

export function productSale(context: PageContext, saved: NonNullable<ProductForm['saved']>, reload: () => void, add: () => void) {
  const { productId, variantId, draftId, revision, fields, stage, skus } = saved;
  const { sku } = fields;
  const pin = { draftId, expectedRevision: revision };
  const t = (en: string, pl: string) => isPolish(context.locale) ? pl : en;
  const area = el('fieldset', {}, el('legend', {}, t('Start selling', 'Rozpocznij sprzedaż')));
  const status = el('p', { role: 'status' }), steps = el('div');
  const correct = button(t('Correct new size', 'Popraw nowy rozmiar'), add);
  const stale = t('Reopen the saved draft to check its current state.', 'Otwórz ponownie szkic i sprawdź jego stan.');
  const lastActive = t('Keep one size active. Activate or restore another size first, or use the full editor to withdraw the entire product.',
    'Jeden rozmiar musi pozostać aktywny. Najpierw aktywuj lub przywróć inny rozmiar albo wycofaj cały produkt w pełnym edytorze.');
  function stop(code: string, { subject = code, priceRecorded = false } = {}) {
    const orderRemedy = orderPriceRemedy(t, subject);
    if (orderRemedy) {
      status.textContent = [
        priceRecorded && t('Initial price recorded.', 'Zapisano pierwszą cenę.'),
        t('Price check blocked. The store could not verify order history. Publishing a draft alone does not put a size up for sale.',
          'Nie można sprawdzić ceny, bo nie udało się zweryfikować historii zamówień. Samo opublikowanie szkicu nie włącza sprzedaży rozmiaru.'),
        orderRemedy,
        t('After verification, reopen the saved draft and choose Check publication.',
          'Po weryfikacji otwórz ponownie zapisany szkic i wybierz Sprawdź publikację.'),
        code, subject !== code && subject,
      ].filter(Boolean).join(' · ');
      return steps.replaceChildren();
    }
    const remedy = code === 'operator_stock_unavailable'
      ? t('Request a fresh stock sync for this SKU.', 'Odśwież stan magazynowy tego SKU.')
      : code === 'catalog_lifecycle_last_active_child' ? lastActive
      : code === 'expected_state_mismatch' || code === 'price_list_not_active'
        ? t('Ask the price owner to check the current entry and price list.', 'Poproś opiekuna cen o sprawdzenie ceny i cennika.')
        : code === 'operator_required' ? t('Sign in as an administrator.', 'Zaloguj się jako administrator.') : '';
    status.textContent = [code, remedy, stale].filter(Boolean).join(' · ');
    steps.replaceChildren();
  }
  function next(label: string, run: () => Promise<void>, container: HTMLElement = steps) {
    container.append(button(label, async () => {
      if (area.disabled) return;
      area.disabled = true;
      status.textContent = '';
      try { await run(); }
      catch { stop('starter_response_invalid'); }
      finally { area.disabled = false; }
    }));
  }

  async function successor(change: ProductChange) {
    const built = await actWithNewKey(drafts, { ...pin, action: 'successor', change });
    if (!built.ok) return stop(built.code);
    if (!('schemaVersion' in built.value) || built.value.schemaVersion !== 4 || built.value.product.id !== productId)
      return stop('catalog_publication_candidate_invalid');
    const revised = await actWithNewKey(drafts, { ...pin, action: 'revise', payload: built.value });
    if (!revised.ok) return stop(revised.code);
    reload();
  }

  async function review(head: Current['head'] | null, change?: { expectedRevision: number; price?: Price }, before?: string) {
    const prepared = await actWithNewKey(drafts, { ...pin, action: 'prepare', expectedHead: head });
    if (!prepared.ok) return stop(prepared.code);
    const value = prepared.value;
    if (!('candidateDigest' in value) || !value.candidateDigest || !value.preparation?.postStateDigest
      || value.impact.productId !== productId || value.impact.skuIds.length !== skus.length
      || skus.some(row => !value.impact.skuIds.includes(row.variantId)))
      return stop('catalog_publication_candidate_invalid');
    if (value.preparation.structural.outcome !== 'staged') return stop('catalog_publication_candidate_invalid');
    // The native preview omits the media verifier and transactional activation assessment.
    // The command checks both before committing. Never present those pending checks as passed.
    const blockers = value.issues.filter(issue =>
      !(issue.code === 'catalog_publication_media_validation_unavailable' && issue.path === 'publication.evidence.media')
      && !((change || stage === 'subscribe' || stage === 'remove_recurring') && issue.code === 'activation_unknown' && issue.path === 'publication'));
    if (blockers.length) return stop(blockers.map(issue => issue.path + ' ' + issue.code).join(', '));
    const { candidateDigest, candidateRef, expectedHead } = value;
    const candidate = { candidateDigest, candidateRef, productId };
    const postStateDigest = value.preparation.postStateDigest;
    const approveKey = createBrowserIdentifier(), publishKey = createBrowserIdentifier();
    if (!approveKey || !publishKey) return stop('starter_identifier_unavailable');
    const effect = stage === 'subscribe' ? t('Allow new subscriptions', 'Włącz nowe subskrypcje')
      : stage === 'remove_recurring' ? t('Stop new subscriptions', 'Wyłącz nowe subskrypcje')
      : stage === 'edit' ? t('Publish mapping', 'Opublikuj powiązanie')
      : stage === 'compensate' ? t('Publish correction', 'Opublikuj korektę')
      : stage === 'withdraw' ? t('Withdraw this size', 'Wycofaj ten rozmiar')
      : stage === 'restore' ? t('Restore this size', 'Przywróć ten rozmiar')
      : change ? t('Activate sale', 'Włącz sprzedaż') : t('Release without sale', 'Opublikuj bez sprzedaży');
    steps.replaceChildren(el('p', {}, effect, ' · ', fields.name[context.locale], ' · ', sku, ' · ', fields.size,
      ' · ', fields.variant[context.locale], ' · ', fields.net, ' ', fields.unit, ' · ', fields.gtin,
      ' · ', before && before !== fields.logisticsRef ? before + ' → ' : '', fields.logisticsRef, ' · ', t('Saved revision ', 'Zapisana wersja '), revision,
      ' · ', fields.mediaRef, stage === 'withdraw' ? '' : t(' (verified at approval)', ' (weryfikacja podczas zatwierdzenia)'),
      ' · ', t('Previous publication ', 'Poprzednia publikacja '), head?.revision ?? '—'),
      el('details', {}, el('summary', {}, t('Decision details', 'Szczegóły decyzji')),
        el('code', {}, candidateRef, ' · ', candidateDigest, ' · ', postStateDigest)));
    for (const row of skus) if (row.variantId !== variantId) steps.append(el('p', {},
      t('Other size', 'Inny rozmiar'), ' · ', row.fields.sku, ' · ', row.fields.size, ' · ', row.fields.logisticsRef));
    if (stage === 'subscribe' || stage === 'remove_recurring') {
      const plan = recurringCheckoutChoices(context.config);
      steps.append(el('p', {}, recurringTemplateVersion, ' · ', t('Quantity', 'Liczba sztuk'), ' 1–',
        plan.maxQuantity, ' · ', t('Days', 'Dni'), ' ',
        plan.cadenceDays.join(' / '), ' · ',
        t('One-time orders and existing agreements remain unchanged.', 'Zakupy jednorazowe i obecne umowy pozostają bez zmian.')));
    }
    if (change?.price) steps.append(el('p', {}, t('Gross price in minor units ', 'Cena brutto w najmniejszych jednostkach '),
      context.config.market.currency, ' · ', change.price.unitPriceMinor,
      t(' · Final eligibility is checked on publication.', ' · Dostępność sprzedaży zostanie sprawdzona przy publikacji.')));
    next(t('Approve saved revision', 'Zatwierdź zapisaną wersję'), async () => {
      const decision = await act(publication, { ...candidate, action: 'approve', postStateDigest }, approveKey);
      if (!decision.ok) {
        if (decision.code !== 'publication_approval_wrong') return stop(decision.code);
        // Only the native command can confirm that this decision still matches.
        status.textContent = t('An approval already exists. Publication will verify it again.',
          'Zgoda już istnieje. Publikacja sprawdzi ją ponownie.');
      }
      steps.lastChild?.remove();
      next(effect, async () => {
        const issued = await act(publication, { action: 'publish', ...candidate, expectedHead,
          changes: change ? [{ variantId, expectedRevision: change.expectedRevision, state: stage === 'withdraw' ? 'withdrawn' : 'active' }] : [],
          ...(change?.price ? { price: change.price } : {}) }, publishKey);
        if (!issued.ok) {
          const check = await actWithNewKey(publication, { action: 'receipt', productId, commandKey: publishKey });
          if (!check.ok || !('receipt' in check.value) || !('head' in check.value.receipt)) {
            const subject = issued.path === 'pricing.readiness' ? issued.subject : undefined;
            return stop(issued.code, { subject: subject ?? issued.code });
          }
        }
        await inspect();
      });
    });
  }

  async function inspect(priceRecorded = false) {
    steps.replaceChildren();
    correct.remove();
    const current = await actWithNewKey(publication, { action: 'current', productId });
    if (!current.ok) return stop(current.code);
    if ('outcome' in current.value && current.value.outcome === 'unpublished' && stage === 'release')
      return review(null);
    if (!('head' in current.value) || !('observations' in current.value)) return stop('catalog_publication_lineage_unknown');
    const { head } = current.value;
    const exact = await actWithNewKey(publication, { action: 'exact', head, cursor: null });
    if (!exact.ok) return stop(exact.code);
    if (!('items' in exact.value) || exact.value.schemaVersion !== 3 || exact.value.product.id !== productId
      || exact.value.product.source.draftId !== draftId) return stop('head_conflict');
    const { product, items } = exact.value;
    const pending = product.source.revision !== revision;
    if (pending && product.source.revision !== saved.sourceRevision) return stop('head_conflict');
    const adding = pending && stage === 'add';
    const target = items.find(row => row.reference.skuId === variantId);
    if (items.length !== skus.length - Number(adding) || items.some(item => !skus.some(row =>
      row.variantId === item.reference.skuId && row.fields.sku === item.facts.code
      && (row.fields.logisticsRef === item.facts.logisticsRef || pending && row.variantId === variantId
        && (stage === 'edit' || stage === 'compensate'))))) return stop('catalog_publication_source_mismatch');
    if (adding && !target) {
      area.append(correct);
      return review(head);
    }
    if (!target) return stop('catalog_publication_source_mismatch');
    if (pending && (stage === 'edit' || stage === 'compensate')) return review(head, undefined, target.facts.logisticsRef ?? '');
    if (pending && (stage === 'subscribe' || stage === 'remove_recurring')) return review(head);
    if (pending && stage === 'withdraw') return review(head, { expectedRevision: target.reference.revision });
    const live = target.facts.lifecycleState === 'active';
    steps.append(el('p', {}, t('Published revision ', 'Opublikowana wersja '), head.revision, ' · ', sku, ' · ', fields.logisticsRef));
    if (!pending) {
      const hasDraft = items.some(row => row.facts.lifecycleState === 'draft');
      for (const item of items) {
        const { code, lifecycleState, logisticsRef } = item.facts;
        if (lifecycleState === 'active') next(t('Change price', 'Zmień cenę') + ' · ' + code, async () => {
          const panel = el('section', { 'data-price-review': code });
          steps.replaceChildren(panel);
          const recurring = item.facts.sellableInSubscription
            && item.facts.memberships.some(row => row.admitted && row.offerVersion === recurringTemplateVersion);
          const plan = context.config.subscriptionOffers.classic;
          const { cadenceDays, maxQuantity } = recurringCheckoutChoices(context.config);
          const example = recurring && cadenceDays.includes(28) && cadenceDays.includes(56) && maxQuantity >= 2
            && Math.max(item.facts.minQuantity, context.config.offer.minUnits, plan.checkoutMinimumBaseUnits ?? plan.minimumBaseUnits) === 1;
          await reviewPrice(code, item.reference.skuId, { recurring, example }, t, panel, (label, run) => next(label, run, panel), inspect);
        });
        if (hasDraft) continue;
        if (lifecycleState === 'withdrawn') {
          steps.append(el('p', {}, code, ' · ', t('Withdrawn. Service existing orders through the OMS.',
            'Wycofano. Dotychczasowe zamówienia obsłuż w OMS.'), ' · ', link(context.t('support'), routes.support[context.locale])));
          next(t('Prepare restoration', 'Przygotuj przywrócenie') + ' · ' + code,
            () => successor({ kind: 'restore', sku: code }));
        }
        if (lifecycleState !== 'active') continue;
        if (skus.length === 1) steps.append(button(t('Add size', 'Dodaj rozmiar'), add));
        const recurring = item.facts.sellableInSubscription;
        if (!recurring || item.facts.memberships.some(row => row.admitted && row.offerVersion === recurringTemplateVersion)) {
          next((recurring ? t('Review removal', 'Sprawdź wyłączenie') : t('Review subscription', 'Sprawdź subskrypcję')) + ' · ' + code,
            () => successor({ kind: recurring ? 'remove_recurring' : 'subscribe', sku: code }));
        }
        const mapping = el('input', { name: 'mapping', required: true, value: logisticsRef ?? '', maxLength: 240 });
        steps.append(el('label', {}, code + ' · ' + t('Warehouse reference', 'Identyfikator magazynowy'), mapping));
        next(t('Save mapping', 'Zapisz powiązanie') + ' · ' + code, async () => {
          if (mapping.reportValidity()) await successor({ kind: 'edit', sku: code, logisticsRef: mapping.value });
        });
        if (stage === 'edit' && code === sku) next(t('Prepare correction', 'Przygotuj korektę') + ' · ' + code,
          () => successor({ kind: 'compensate', sku: code }));
        if (items.some(row => row.facts.code !== code && row.facts.lifecycleState === 'active'))
          next(t('Prepare withdrawal', 'Przygotuj wycofanie') + ' · ' + code,
            () => successor({ kind: 'withdraw', sku: code }));
        else steps.append(el('p', {}, code, ' · ', lastActive));
      }
      if (!hasDraft && target.facts.lifecycleState === 'withdrawn') return;
    }
    const stock = await actWithNewKey('operator.catalogStockList', { includeSku: sku });
    if (!stock.ok) return stop(stock.code);
    const row = stock.value.items.find(entry => entry.sku === sku);
    const available = !!row?.updatedAt && !row.stale && (row.availableQuantity ?? 0) > 0;
    steps.append(el('p', {}, t('Warehouse ', 'Magazyn '), row?.source ?? '—', ' · ', row?.availableQuantity ?? '—', ' · ',
      row?.updatedAt ?? '—', available ? '' : t(' · Request a fresh stock sync for this SKU.', ' · Odśwież stan magazynowy tego SKU.')));
    next(t('Refresh stock', 'Odśwież stan SKU') + ' · ' + sku, inspect);
    const priceTarget = await actWithNewKey(publication, { action: 'price-target' });
    if (!priceTarget.ok) return stop(priceTarget.code);
    if (!('policy' in priceTarget.value)) return stop('price_setup_dependency_unavailable');
    const { priceListId, policy, currency } = priceTarget.value;
    const query = { priceListId, variantId };
    const preview = await actWithNewKey(publication, { action: 'price-preview', ...query });
    if (!preview.ok) return stop(preview.code, { priceRecorded });
    if (live && !pending && 'priceSetup' in preview.value && preview.value.priceSetup.hasPending) {
      status.textContent = t('A price change is scheduled. Select Change price for details.',
        'Zaplanowano zmianę ceny. Wybierz Zmień cenę, aby sprawdzić szczegóły.');
      return;
    }
    if (!('priceSetup' in preview.value) || !preview.value.listEffective || preview.value.priceSetup.hasPending)
      return stop('price_list_not_active');
    const { current: entry, currentCount } = preview.value.priceSetup;
    const priceList = (name?: string) => el('p', {}, t('Price list', 'Cennik'), ' · ', name ?? priceListId, ' · ', currency);
    steps.append(priceList(preview.value.priceListName));
    if (currentCount === 0 && !entry && !live) {
      const amount = el('input', { type: 'number', required: true, min: 1, max: 2147483647, step: 1 });
      steps.append(el('label', {}, t('Initial gross price in minor units', 'Pierwsza cena brutto w najmniejszych jednostkach'), ' · ', currency, amount));
      next(t('Preview initial price', 'Sprawdź pierwszą cenę'), async () => {
        if (!amount.reportValidity()) return;
        const unitPriceMinor = amount.valueAsNumber;
        const proposed = await actWithNewKey(publication, { action: 'price-preview', ...query, unitPriceMinor });
        if (!proposed.ok) return stop(proposed.code);
        if (!('priceSetup' in proposed.value) || !proposed.value.listEffective || proposed.value.priceSetup.hasPending
          || proposed.value.priceSetup.currentCount || !proposed.value.priceSetup.proposed) return stop('expected_state_mismatch');
        steps.replaceChildren(priceList(proposed.value.priceListName),
          el('p', {}, sku, ' · ', currency, ' · ', unitPriceMinor, ' · ', context.money(unitPriceMinor)));
        next(t('Confirm initial price', 'Zatwierdź pierwszą cenę'), async () => {
          const price = await actWithNewKey(publication, { action: 'price-apply', ...query, unitPriceMinor, policyRevisionId: policy.revisionId });
          if (!price.ok) return stop(price.code);
          await inspect('receipt' in price.value && 'current' in price.value.receipt
            && price.value.receipt.current.unitPriceMinor === unitPriceMinor);
        });
      });
      return;
    }
    if (!entry || currentCount !== 1) return stop('expected_state_mismatch');
    steps.append(el('p', {}, currency, ' · ', entry.unitPriceMinor, ' · ', entry.validFrom));
    if (!available) return;
    if (live) {
      const quoted = await actWithNewKey('offer.validate', { cart: { schemaVersion: 1, configuration: context.config.id,
        mode: 'one_time', cadenceDays: null, lines: [{ sku, quantity: 1 }] } });
      if (!quoted.ok) return stop(quoted.code);
      if (quoted.value.subtotalMinor !== entry.unitPriceMinor || quoted.value.currency !== currency)
        return stop('expected_state_mismatch');
      status.textContent = t('Available for one-time purchase', 'Dostępny w sprzedaży jednorazowej');
      return;
    }
    if (pending && (stage === 'activate' || stage === 'restore')) {
      next(t('Review activation', 'Sprawdź aktywację'), () => review(head, { expectedRevision: target.reference.revision,
        price: { entryId: entry.entryId, unitPriceMinor: entry.unitPriceMinor, policyRevisionId: policy.revisionId, priceListId } }));
      return;
    }
    next(t('Save activation draft', 'Zapisz szkic aktywacji'), async () => {
      const built = await actWithNewKey(drafts, { action: 'activation', ...pin });
      if (!built.ok) return stop(built.code);
      if (!('schemaVersion' in built.value) || built.value.schemaVersion !== 4 || built.value.product.id !== productId
        || !built.value.skus.some(row => row.id === variantId)) return stop('catalog_publication_candidate_invalid');
      const revised = await actWithNewKey(drafts, { action: 'revise', ...pin, payload: built.value });
      if (!revised.ok) return stop(revised.code);
      reload();
    });
  }
  area.append(status, steps);
  next(t('Check publication', 'Sprawdź publikację'), inspect);
  return area;
}
