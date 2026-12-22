import { bundleChoices, bundleSlots, lineProductLabel } from '../../shared/cart-draft.ts';
import { quantityChoices } from '../../shared/subscription-offer.ts';
import type { PackageEditPreview } from '@openlup/platform/subscriptions/contracts';
import type { EditorCandidate, EditorSubscription } from '../../shared/subscription-edit.ts';
import type { PageContext } from '../context.ts';
import { el, link } from '../dom.ts';
import { routes } from '../../shared/routes.ts';
import { classicDraft, classicChanged, classicRequest, changeClassicQuantity, removeClassicLine, addClassicLine,
  distributeClassic, toggleClassicAddon, validClassic, units, type ClassicDraft } from '../editors/classic-model.ts';
import { currentPackage, savePackage, appendBundleTaxNotice, editorAction, editorAccount, text, notice, control, date, quoteRows, key, replaceEditor } from '../editors/view.ts';
import { bindRecurringVariants, isRecord } from '../../shared/offer.ts';

export function classicEditorPage(context: PageContext): HTMLElement {
  const root = el('div',{},el('h1',{},text(context,'classic')),el('p',{ role: 'status' },text(context,'loading')));
  const values = context.config.subscriptionEditing;
  let active = true;
  context.onDispose(() => { active = false; });
  let subscription: EditorSubscription, baseline: ClassicDraft, draft: ClassicDraft;
  let catalog: EditorCandidate[] = [], catalogLoading = true, catalogFailed = false;
  let preview: (NonNullable<PackageEditPreview['packageEdit']> & { cutoff: string | null }) | null = null, previewing = false, applying = false;
  let error = '', lineError: { id: string; message: string } | null = null;
  const id = context.query.get('subscription') ?? '';
  const label = (variantId: string) => {
    const item = catalog.find(product => product.variantId === variantId);
    if (!item) return subscription.lines.find(line => line.variantId === variantId)?.title ?? variantId;
    return item.minQuantity ? `${item.name[context.locale]} · ${item.sku}` : item.name[context.locale];
  };
  let offer = context.config.subscriptionOffers.classic;
  const eligible = (sku: string) => quantityChoices(offer,sku,draft.planDays);
  const admitted = (value = draft) => validClassic(value,offer,catalog.filter(item => item.sellable && item.selectable));
  const quantity = (id: string, direction: -1 | 1) => {
    // A published first order can grow towards the edit minimum. Review still checks the full set.
    const minimum = catalog.find(item => item.variantId === id)?.minQuantity
      ? Math.min(units(draft.base), values.minimumBaseUnits) : values.minimumBaseUnits;
    return changeClassicQuantity(draft,id,direction,minimum,values.maximumQuantity,offer,catalog);
  };
  const changed = () => classicChanged(baseline,draft);
  function change(next: ClassicDraft) { draft = next; preview = null; error = ''; lineError = null; render(); }
  function render() {
    const page = el('section',{ class: 'panel','data-testid': 'classic-editor' },el('h1',{},text(context,preview ? 'reviewTitle' : 'classic')));
    if (!subscription.canEditUpcomingPackage) {
      page.append(el('p',{ role: 'alert','data-testid': 'editor-error' },notice(context,subscription.editBlockedReason ?? 'unavailable')),
        link(text(context,'close'),routes.account[context.locale])); replaceEditor(root,page); return;
    }
    if (preview) {
      page.append(currentPackage(context, subscription, preview.cutoff),
        quoteRows(context,preview.currentRecurringPrice,preview.newRecurringPrice,preview.delta,preview.shipping),
        el('h2',{},text(context,'proposedPackage')),
        el('ul',{},...draft.base.map(line => el('li',{},`${line.qty} × ${label(line.variantId)}`)),
          ...draft.addons.map(line => el('li',{},`${line.qty} × ${label(line.variantId)}`))),
        el('p',{},text(context,'everyDays',{ days: draft.planDays })),
        el('p',{},text(context,'nextCycle',{ date: date(context,preview.effectiveCycleAt) })),
        el('p',{},text(context,'pricePolicy',{ date: date(context,preview.effectiveCycleAt) })),
        el('div',{ class: 'actions' },control(text(context,'back'),() => { preview = null; render(); },applying),
          control(text(context,'confirm'),confirm,applying || !changed())));
    } else {
      page.append(el('h2',{},text(context,'currentPackage')),
        el('ul',{},...subscription.lines.map(line => el('li',{},`${line.qty} × ${label(line.variantId)}`))),
        el('p',{},text(context,'minimum',{ count: values.minimumBaseUnits })));
      if (units(draft.base) < values.minimumBaseUnits) page.append(el('p',{ role: 'alert','data-testid': 'minimum-banner' },text(context,'belowMinimum')));
      const lines = el('fieldset',{},el('legend',{},text(context,'proposedPackage')));
      for (const line of draft.base) {
        const name = label(line.variantId), remaining = units(draft.base)-line.qty;
        const refusal = draft.base.length <= 1 ? text(context,'lastLine') : remaining < values.minimumBaseUnits
          ? text(context,'removeMinimum',{ remaining,minimum: values.minimumBaseUnits }) : null;
        const remove = control(text(context,'remove',{ name }),() => {
          const next = removeClassicLine(draft,line.variantId,values.minimumBaseUnits);
          if (next) change(next); else { lineError = { id: line.variantId,message: refusal! }; render(); }
        },previewing);
        const hint = `remove-${line.variantId}`;
        if (refusal) { remove.setAttribute('aria-disabled','true'); remove.setAttribute('aria-describedby',hint); }
        const row = el('div',{ class: 'panel','data-testid': `editor-line-${line.variantId}` },el('h3',{},name),
          el('p',{},`${line.qty} × ${catalog.find(item => item.variantId === line.variantId)?.physicalSize ?? '—'} g`),
          el('output',{ 'aria-label': text(context,'quantity') },line.qty),
          control(text(context,'decrease',{ name }),() => change(quantity(line.variantId,-1)),
            previewing || quantity(line.variantId,-1) === draft),
          control(text(context,'increase',{ name }),() => change(quantity(line.variantId,1)),previewing || quantity(line.variantId,1) === draft),remove);
        if (refusal) row.append(el('p',{ id: hint,class: 'small' },refusal));
        if (lineError?.id === line.variantId) row.append(el('p',{ role: 'alert' },lineError.message));
        lines.append(row);
      }
      lines.append(control(text(context,'distribute'),() => change(distributeClassic(draft)),previewing || !admitted(distributeClassic(draft))));
      const candidates = el('fieldset',{},el('legend',{},text(context,'candidates')));
      for (const item of catalog.filter(product => product.selectable && product.sellable && eligible(product.sku).length > 0 && !product.isAddon && !draft.base.some(line => line.variantId === product.variantId))) {
        const add = control(text(context,'add',{ name: label(item.variantId) }),() => change(addClassicLine(draft,item.variantId,values.maximumBaseLines,eligible(item.sku)[0]!)),previewing || draft.base.length >= values.maximumBaseLines);
        add.setAttribute('data-variant',item.variantId);
        candidates.append(el('div',{},add,el('span',{ class: 'small' },text(context,'sizeValue',{ size: item.physicalSize }))));
      }
      const plans = el('fieldset',{},el('legend',{},text(context,'plan')));
      for (const days of values.planDays) {
        const choice = control(text(context,'everyDays',{ days }),() => change({ ...draft,planDays: days }));
        choice.setAttribute('aria-pressed',String(days === draft.planDays)); plans.append(choice);
      }
      page.append(lines,candidates,plans);
      const extras = [...baseline.addons, ...catalog.flatMap(item => {
        const qty = eligible(item.sku)[0];
        return item.isAddon && item.sellable && item.selectable && qty && !baseline.addons.some(line => line.variantId === item.variantId)
          ? [{ variantId: item.variantId, qty }] : [];
      })];
      if (extras.length) page.append(el('fieldset',{},el('legend',{},text(context,'addons')),
        ...extras.flatMap(line => {
          const included = draft.addons.some(item => item.variantId === line.variantId);
          const next = toggleClassicAddon(draft,{ ...baseline, addons: extras },line.variantId);
          if (!included && !admitted(next)) return [];
          const saved = baseline.addons.some(item => item.variantId === line.variantId);
          return [control(text(context,included ? 'removeAddon' : saved ? 'restoreAddon' : 'add',
            { name: label(line.variantId),quantity: line.qty }),() => change(next))];
        })));
      if (catalogLoading) page.append(el('p',{ role: 'status' },text(context,'catalogLoading')));
      if (catalogFailed) page.append(el('p',{ role: 'alert' },text(context,'catalogUnavailable')));
      page.append(control(text(context,'review'),review,catalogLoading || catalogFailed || previewing || !changed() || !admitted()),
        el('p',{},text(context,'units',{ count: units(draft.base) })),
        el('div',{ 'data-testid': 'sized-invitation' },el('p',{},text(context,'invitationBody')),
          link(text(context,'invitation'),`${routes.sizedEdit[context.locale]}?subscription=${encodeURIComponent(id)}&optIn=1`)));
    }
    if (error) page.append(el('p',{ role: 'alert','data-testid': 'editor-error' },error));
    const close = control(text(context,'close'),() => context.navigate(routes.account[context.locale]),applying);
    page.append(close); replaceEditor(root,page);
  }
  async function review() {
    if (previewing || !changed() || catalogLoading || catalogFailed || !admitted()) return;
    const reviewed = draft;
    previewing = true; error = ''; render();
    try {
      const result = await editorAction('subscription.preview',{ request: classicRequest(subscription,draft) },key('classic-preview')) as PackageEditPreview;
      if (!active || reviewed !== draft) return;
      if (result.preview.subscriptionId !== id || result.preview.templateVersion !== subscription.templateVersion) throw new Error('stale_preview');
      if (!result.preview.canApply) { error = notice(context,result.preview.blockedReason ?? 'unavailable'); return; }
      if (!result.packageEdit?.quoteHash || result.quoteHash !== result.packageEdit.quoteHash
        || !result.packageEdit.effectiveCycleAt || !Number.isFinite(Date.parse(result.packageEdit.effectiveCycleAt))) throw new Error('preview_unavailable');
      preview = { ...result.packageEdit, cutoff: result.preview.editCutoffAt };
    } catch (caught) { error = caught instanceof Error && caught.message === 'subscription_edit_inventory_unavailable'
      ? notice(context,caught.message) : caught instanceof Error && caught.message === 'subscription_reprice_below_minimum_order_units'
      ? text(context,'belowMinimum') : text(context,'pricingFailed'); }
    finally { previewing = false; render(); }
  }
  async function confirm() {
    if (applying || !preview || !changed()) return;
    applying = true; error = ''; render();
    try {
      if (!await savePackage(subscription,classicRequest(subscription,draft,preview.quoteHash),key('classic-confirm'),() => active)) return;
      context.navigate(`${routes.account[context.locale]}?packageSaved=1`);
    } catch (caught) {
      preview = null;
      const code = caught instanceof Error ? caught.message : '';
      if (code === 'save_unconfirmed') {
        subscription = { ...subscription,canEditUpcomingPackage: false,editBlockedReason: code };
        return;
      }
      error = /window_closed|payment_blocked|cycle_locked|inventory_unavailable/u.test(code) ? notice(context,code) : text(context,'saveFailed');
      if (/stale_template/u.test(code)) {
        try { const refreshed = (await editorAccount()).find(item => item.subscriptionId === id); if (refreshed) { subscription = refreshed; baseline = classicDraft(subscription); } } catch { /* Keep the failed draft visible. */ }
      }
    } finally { applying = false; render(); }
  }
  void (async () => {
    try {
      const found = (await editorAccount()).find(item => item.subscriptionId === id && item.offerVersion === 'classic');
      if (!active) return;
      if (!found) throw new Error('subscription_unavailable');
      if (found.bundles) return replaceEditor(root, bundleEditor(context, found));
      subscription = found; baseline = classicDraft(found); draft = structuredClone(baseline); render();
      try {
        const result = await editorAction('subscription.catalog',{ subscriptionRef: id,mode: 'classic' });
        if (!isRecord(result) || !Array.isArray(result.candidates)) throw new Error('catalog_unavailable');
        catalog = result.candidates as EditorCandidate[];
        offer = bindRecurringVariants(context.config, catalog.flatMap(({ sku, minQuantity }) =>
          minQuantity === undefined ? [] : [{ sku, minQuantity }])).subscriptionOffers.classic;
      } catch { catalogFailed = true; }
      catalogLoading = false; render();
    } catch (caught) { root.replaceChildren(el('h1',{},text(context,'classic')),el('p',{ role: 'alert' },
      caught instanceof Error ? notice(context,caught.message) : text(context,'unavailable')),link(text(context,'close'),routes.account[context.locale])); }
  })();
  return root;
}

function bundleEditor(context: PageContext, subscription: EditorSubscription): HTMLElement {
  let active = true;
  context.onDispose(() => { active = false; });
  const page = el('section', { class: 'panel' }, el('h1', {}, text(context, 'proposedPackage')),
    el('p', {}, text(context, 'nextCycle', { date: date(context, subscription.nextCycleAt) })));
  appendBundleTaxNotice(context, page);
  const current = subscription.recurringTotal;
  if (!subscription.canEditUpcomingPackage || !current) {
    page.append(el('p', { role: 'alert' }, notice(context, subscription.editBlockedReason ?? 'unavailable')));
  } else for (const bundle of subscription.bundles ?? []) {
    const card = context.config.offer.bundleOffers?.find(item => item.code === bundle.code);
    const title = card?.title[context.locale] ?? bundle.code;
    const group = el('fieldset', {}, el('legend', {}, `${bundle.quantity} × ${title}`));
    page.append(group);
    if (!card || !bundle.editable || !('groups' in card.contents) || !bundle.groups || !bundle.limits) {
      for (const choice of bundle.choices) group.append(el('p', {},
        `${choice.quantity} × ${lineProductLabel(context.catalogueProducts, choice.sku, context.locale)}`));
      continue;
    }
    const remaining = new Map(bundle.choices.map(item => [item.sku, item.quantity]));
    const slots = bundleSlots({ ...card, contents: { pricing: card.contents.pricing, groups: bundle.groups } }).map((allowed, index) => {
      const currentSku = allowed.find(sku => remaining.get(sku));
      if (!currentSku) throw new Error('subscription_edit_stale_template');
      remaining.set(currentSku, remaining.get(currentSku)! - 1);
      const slot = el('select', { 'aria-label': `${title} · ${index + 1}` }, ...allowed.map(sku =>
        el('option', { value: sku, selected: sku === currentSku }, lineProductLabel(context.catalogueProducts, sku, context.locale))));
      group.append(slot);
      return slot;
    });
    const output = el('div', { role: 'status' });
    const errorSlot = el('div');
    const review = control(text(context, 'review'), async () => {
      if (group.disabled || review.disabled) return;
      const request = { subscriptionId: subscription.subscriptionId, expectedTemplateVersion: subscription.templateVersion,
        action: 'edit_checkout_bundle', bundleLineKey: bundle.lineKey, choices: bundleChoices(slots.map(slot => slot.value)) };
      group.disabled = true;
      output.replaceChildren();
      errorSlot.replaceChildren();
      try {
        const result = await editorAction('subscription.preview', { request }) as {
          action: string; subscriptionId: string; templateVersion: number; effectiveCycleAt: string;
          quoteAcceptance: string; currentTotal: typeof current; newTotal: typeof current;
          shipping: { currentMinor: number; proposedMinor: number }; taxMinor: number | null };
        if (!active) return;
        const { quoteAcceptance, currentTotal, newTotal, shipping, taxMinor, effectiveCycleAt } = result;
        if (!quoteAcceptance || result.action !== request.action || result.subscriptionId !== request.subscriptionId
          || result.templateVersion !== request.expectedTemplateVersion || !Number.isFinite(Date.parse(effectiveCycleAt))
          || !currentTotal || !newTotal || !shipping || taxMinor === undefined) throw new Error('starter_quote_refresh_required');
        const identity = key('bundle-edit');
        const confirm = control(text(context, 'confirm'), async () => {
          if (!active || group.disabled || confirm.disabled) return;
          confirm.disabled = group.disabled = true;
          errorSlot.replaceChildren();
          try {
            const accepted = { ...request, quoteAcceptance };
            if (!await savePackage(subscription, accepted, identity, () => active)) return;
            context.navigate(`${routes.account[context.locale]}?packageSaved=1`);
          } catch (error) {
            if (!active) return;
            output.replaceChildren();
            group.disabled = error instanceof Error && error.message === 'save_unconfirmed';
            errorSlot.replaceChildren(el('p', { role: 'alert' }, error instanceof Error ? notice(context, error.message) : text(context, 'saveFailed')));
          }
        });
        const contents = (choices: typeof bundle.choices) => el('ul', {}, ...choices.map(item =>
          el('li', {}, `${item.quantity} × ${lineProductLabel(context.catalogueProducts, item.sku, context.locale)}`)));
        output.append(el('h3', {}, text(context, 'currentPackage')), contents(bundle.choices),
          el('h3', {}, text(context, 'proposedPackage')), contents(request.choices),
          el('p', {}, text(context, 'everyDays', { days: subscription.cadenceDays })),
          el('p', {}, text(context, 'renewalDate', { date: date(context, effectiveCycleAt) })),
          quoteRows(context, currentTotal, newTotal, { ...newTotal, amountMinor: newTotal.amountMinor - currentTotal.amountMinor }, shipping, taxMinor), confirm);
      } catch (error) {
        if (!active) return;
        errorSlot.replaceChildren(el('p', { role: 'alert' }, error instanceof Error ? notice(context, error.message) : text(context, 'pricingFailed')));
      } finally { if (active) group.disabled = false; }
    });
    const original = slots.map(slot => slot.value);
    const change = () => {
      output.replaceChildren();
      errorSlot.replaceChildren();
      const quantities = bundleChoices(slots.map(slot => slot.value));
      for (const slot of slots) for (const option of slot.options ?? []) {
        const used = quantities.find(item => item.sku === option.value)?.quantity ?? 0;
        option.disabled = option.value !== slot.value && used >= (bundle.limits![option.value] ?? 0);
      }
      review.disabled = quantities.every(item => original.filter(sku => sku === item.sku).length === item.quantity)
        || quantities.some(item => item.quantity > (bundle.limits![item.sku] ?? 0));
    };
    for (const slot of slots) slot.addEventListener('change', change);
    change();
    group.append(review, output, errorSlot);
  }
  page.append(link(text(context, 'close'), routes.account[context.locale]));
  return page;
}
