import { accountCartPanel } from '../account-cart.ts';
import { appendQuoteTax, shortageNotes, taxPendingNote } from '../quote-acceptance.ts';
import { isQuoteRefusalCode, quoteCopy, quoteRefusalCopy } from '../../owned/quote-copy.ts';
import { quantityChoices } from '../../shared/subscription-offer.ts';
import type { PageContext } from '../context.ts';
import type { Cart, CheckoutSelection, OfferIssue, OfferResult } from '../../shared/offer.ts';
import { addBundle, addProduct, saleBundleCards, cartModes, followsProductModes, staleSelection, bundleChoices, bundleSlots, editableCart, lineProductLabel, selectionLineLabel, lineActions, lineCadence, purchaseLabel, removeCartLine, selectionCadence, selectionMode, withPlan } from '../../shared/cart-draft.ts';
import { bindCatalogueOffers, emptyCart, validateCart, validateCheckoutCart } from '../../shared/offer.ts';
import { firstOrderNote, nativeUnitPrice, refreshLiveQuote, clearLiveQuote } from '../live-quote.ts';
import { isPolish, productPath, routes } from '../../shared/routes.ts';
import { resolveProp65Warning } from '../../shared/config.ts';
import { selectCatalogueProduct } from '../../shared/catalogue-products.ts';
import { append, button, el, link } from '../dom.ts';
import { field, refusal } from '../forms.ts';
import { formatAmount, storefrontAnchor, type QuoteView } from '@openlup/platform/storefront';
import { checkoutStateCopy } from '../../shared/limits.ts';
import {
  createStarterQuoteSession, decideSelectionEntry, defaultSellableCart, deriveQuotePresentation,
  parseSelectionEntry, resolveFixtureQuoteAction, selectionEntryCopy, withoutSelectionEntry,
  type SelectionEntryCatalogue,
  type CartAnswer,
} from '../../shared/selection-entry.ts';

function fixtureQuoteSummary(context: PageContext, quote: Parameters<PageContext['fragments']['checkoutSummary']>[1]) {
  const summary = context.fragments.checkoutSummary(context, quote);
  append(summary, firstOrderNote(context, quote));
  if (quote.taxIncluded === false && quote.taxMinor !== undefined && document.querySelector('[data-openlup-fixture-banner]')) {
    appendQuoteTax(context, summary, quote);
  }
  const pending = taxPendingNote(context, quote);
  if (pending) append(summary, pending);
  return summary;
}

export function homePage(context: PageContext): HTMLElement {
  const { config, locale } = context;
  return el('div', {},
    el('section', { class: 'hero' },
      el('div', {}, el('p', { class: 'eyebrow' }, config.brand.strapline[locale]),
        el('h1', {}, config.copy.heroTitle[locale]),
        el('p', {}, config.copy.heroBody[locale]),
        el('div', { class: 'actions' }, link(context.t('catalog'), routes.catalog[locale], 'button-link'),
          link(context.t('builder'), routes.builder[locale], 'button-link secondary'))),
      el('img', { src: config.media.hero, alt: config.media.heroAlt[locale], width: 320, height: 320 })),
    context.fragments.offerIntro(context),
    productGrid(context),
    el('section', { class: 'panel' }, el('h2', {}, context.t('preview')),
      el('p', {}, config.brand.description[locale]),
      el('p', {}, context.t('sandboxOnly')),
      link(context.t('terms'), routes.terms[locale])));
}

export function catalogPage(context: PageContext): HTMLElement {
  return el('div', {}, el('h1', {}, context.t('catalog')), productGrid(context),
    context.fragments.offerIntro(context));
}

function bundleCard(context: PageContext, card: ReturnType<typeof saleBundleCards>[number]) {
  const { config, locale, catalogueProducts } = context;
  const title = card.title[locale];
  const limits = 'groups' in card.contents ? card.contents.limits : undefined;
  function label(sku: string) {
    const name = lineProductLabel(catalogueProducts, sku, locale);
    return limits ? `${name} · ${isPolish(locale) ? 'maks.' : 'max.'} ${limits[sku]}` : name;
  }
  const slots = bundleSlots(card).map((allowed, index) => el('select', {
    'aria-label': `${title} · ${index + 1}`, 'data-bundle-slot': index,
  }, ...allowed.map(sku => el('option', { value: sku }, label(sku)))));
  const mode = el('select', { 'aria-label': context.t('purchaseMode') },
    ...card.permittedPurchaseModes.map(value => el('option', { value }, purchaseLabel(value, locale))));
  const output = el('div', { role: 'status' });
  const add = button(context.t('buy'), () => {
    const selected = card.permittedPurchaseModes[mode.selectedIndex];
    const values = slots.map(slot => slot.value);
    const excess = limits && bundleChoices(values).find(item => item.quantity > (limits[item.sku] ?? 0));
    if (excess) return output.replaceChildren(el('p', {}, label(excess.sku), ' · ',
      isPolish(locale) ? 'Wybierz inny produkt w jednym z pól.' : 'Choose another product in one of the slots.'));
    const cart = selected && addBundle(config, context.getCart(), card, selected, values);
    if (!cart) return output.replaceChildren(el('p', {}, context.t('cart_invalid')));
    const result = validateCheckoutCart(config, cart, catalogueProducts, 'bundle_only');
    if (!result.ok && result.issues.some(issue => issue.code !== 'minimum_units')) {
      output.replaceChildren(selectionRefusal(context, result.issues));
      return;
    }
    context.setCart(cart);
    output.replaceChildren(el('p', {}, context.t('cartSaved')), link(context.t('cart'), routes.cart[locale], 'button-link'));
  });
  return el('article', { class: 'product-card', 'data-bundle-code': card.code }, el('div', {},
    el('h3', {}, title), el('p', {}, card.code),
    ...('groups' in card.contents ? slots : card.contents.map(item =>
      el('p', {}, `${item.quantity} × ${lineProductLabel(catalogueProducts, item.sku, locale)}`))),
    mode, add, output));
}

function productGrid(context: PageContext): HTMLElement {
  if (context.catalogueSettled === false) return el('p', { role: 'status' }, context.t('loading'));
  return el('div', { class: `products ${context.config.offer.layout}` },
    context.catalogueError ? refusal(context, context.catalogueError, context.t('applicationUnavailable')) : null,
    ...saleBundleCards(context.config, context.catalogueProducts).map(card => bundleCard(context, card)),
    ...context.catalogueProducts.map(product => {
      const card = context.fragments.productCard(context, product);
      if (product.variantTitle !== undefined) {
        if (!product.media) {
          for (const image of card.querySelectorAll('img[src=""]')) image.remove();
          if (context.config.offer.layout === 'list') card.style.gridTemplateColumns = 'minmax(0, 1fr)';
        }
        const path = productPath(product.slug, context.locale);
        for (const anchor of card.querySelectorAll('a')) if (anchor.getAttribute('href') === path) anchor.href = skuHref(path, product.sku);
        append(card, el('p', {}, product.variantTitle));
      }
      return card;
    }));
}

const skuHref = (path: string, sku: string) => `${path}?sku=${encodeURIComponent(sku)}`;

export function productPage(context: PageContext): HTMLElement {
  const selections = context.query.getAll('sku'), slug = context.route.slug ?? '';
  const product = selections.length <= 1 ? selectCatalogueProduct(context.catalogueProducts, slug, selections[0] ?? null) : undefined;
  if (!product) return el('section', {}, el('h1', {}, context.t('notFound')),
    context.catalogueError ? refusal(context, context.catalogueError, context.t('applicationUnavailable')) : null,
    link(context.t('catalog'), routes.catalog[context.locale]), ' · ', link(context.t('support'), routes.support[context.locale]));
  // The ordinary detail view can default to a first variant. Never guess a bundle placement.
  const unambiguous = selections.length === 1 || context.catalogueProducts.filter(item => item.slug === slug).length === 1;
  const codes = context.catalogueSettled !== false && !context.catalogueError && unambiguous
    ? context.fragments.productBundleCodes?.(product.sku) : undefined;
  const offers = codes && codes.length ? saleBundleCards(context.config, context.catalogueProducts).filter(card => codes.includes(card.code)
    && ('groups' in card.contents ? card.contents.groups.some(group => group.skus.includes(product.sku))
      : card.contents.some(item => item.sku === product.sku))) : [];
  const minimum = product.minQuantity ?? 1;
  const quantity = field(context, { name: 'quantity', label: 'quantity', type: 'number', value: String(minimum),
    min: minimum, max: context.config.offer.maxUnits });
  const output = el('div', { 'aria-live': 'polite' });
  const add = button(context.t('buy'), () => {
    const count = Number(quantity.control.value);
    if (!Number.isSafeInteger(count) || count < minimum || count > context.config.offer.maxUnits) {
      output.replaceChildren(refusal(context, 'quantity_invalid', context.t('quantity_invalid')));
      return;
    }
    const cart = addProduct(context.config, context.getCart(), product, count);
    // A partially composed cart may be below the minimum. It is revalidated before checkout.
    const result = validateCheckoutCart(context.config, cart, context.catalogueProducts);
    if (!result.ok && result.issues.some(issue => issue.code !== 'minimum_units')) {
      const issue = result.issues.find(item => item.code !== 'minimum_units')!;
      output.replaceChildren(refusal(context, issue.code, context.t(issue.code)));
      return;
    }
    context.setCart(cart);
    output.replaceChildren(el('p', {}, context.t('cartSaved')),
      link(context.t('cart'), routes.cart[context.locale], 'button-link'));
  });
  return el('article', { class: 'product-detail' },
    product.media ? el('img', { src: product.media, alt: product.mediaAlt[context.locale], width: 440, height: 440 }) : null,
    el('div', {}, link(context.t('catalog'), routes.catalog[context.locale]),
      el('h1', {}, product.name[context.locale]),
      product.variantTitle !== undefined ? el('p', {}, product.variantTitle, ' · ', product.sku) : null,
      ...context.catalogueProducts.filter(item => item.slug === slug && item.sku !== product.sku).map(item =>
        link(item.variantTitle ?? item.sku, skuHref(productPath(slug, context.locale), item.sku))),
      product.description[context.locale] && el('p', {}, product.description[context.locale]),
      product.details[context.locale] && el('p', {}, product.details[context.locale]),
      product.contents && el('p', { class: 'muted' }, `${context.t('packContents')}: ${product.contents}`),
      (() => {
        const warning = resolveProp65Warning(product, context.locale);
        return warning ? el('aside', { class: 'prop65-warning', role: 'note', 'data-prop65': 'true' }, warning) : null;
      })(),
      nativeUnitPrice(context, product),
      quantity.wrapper, add, output,
      ...offers.map(card => bundleCard(context, card))));
}

export function builderPage(context: PageContext): HTMLElement {
  const config = bindCatalogueOffers(context.config, context.catalogueProducts);
  if (context.catalogueSettled === false) return el('p', { role: 'status' }, context.t('loading'));
  if (context.catalogueError) return refusal(context, context.catalogueError, context.t('applicationUnavailable'));
  const products = context.catalogueProducts;
  const initial = context.getCart();
  if (initial.schemaVersion === 2) return cartPage(context);
  if (initial.lines.some(line => !products.some(item => item.sku === line.sku))) {
    return el('div', {}, el('p', { role: 'alert' }, context.t('unknown_sku')), link(context.t('cart'), routes.cart[context.locale]));
  }
  const selected = new Map<string, HTMLInputElement>();
  const unitPrices = new Map<string, HTMLElement>();
  const mode = modeFields(context, initial);
  const result = el('div', { 'aria-live': 'polite' });
  const form = el('form', { class: 'builder' });
  append(form, el('h1', {}, config.copy.offerTitle[context.locale]),
    el('p', {}, context.t('chooseProducts')), rules(context));
  for (const product of products) {
    const quantity = field(context, { name: product.sku, label: 'quantity', type: 'number',
      value: String(initial.lines.find(line => line.sku === product.sku)?.quantity ?? 0),
      min: 0, max: config.offer.maxUnits });
    selected.set(product.sku, quantity.control as HTMLInputElement);
    const unitPrice = el('p'); unitPrices.set(product.sku, unitPrice);
    append(form, el('section', { class: 'builder-row' },
      product.media ? el('img', { src: product.media, alt: product.mediaAlt[context.locale], width: 96, height: 96 }) : null,
      el('div', {}, el('h2', {}, product.name[context.locale]),
        product.variantTitle ? el('p', {}, product.variantTitle, ' · ', product.sku) : null,
        (product.minQuantity ?? 1) > 1 ? el('p', {}, isPolish(context.locale) ? `Minimum ${product.minQuantity} szt.` : `Minimum ${product.minQuantity} units`) : null,
        unitPrice),
      quantity.wrapper));
  }
  append(form, mode.node);
  const submit = el('button', { type: 'submit' }, context.t('addBox'));
  const session = createStarterQuoteSession({ locale: context.locale, expectedCurrency: config.market.currency });
  context.onDispose(() => session.dispose());
  let revision = 0;
  const proceed = button(context.t('checkout'), async () => {
    if (!form.reportValidity()) return;
    const value = validateCart(config, input(), 'checkout', products);
    if (!value.ok) return;
    proceed.disabled = true;
    // The local preview may be stale. Require a matching fresh server quote
    // before leaving the builder. Checkout still asks for address and assent.
    const requested = revision;
    await session.refresh(value.cart, { force: true });
    if (!form.isConnected || requested !== revision) return;
    const checked = session.checkExpiry();
    if ((!checked.acceptable && checked.quote?.notAcceptableReason !== 'tax_calculated_at_address')
      || !deriveQuotePresentation(value.cart, true, checked).offers.includes(storefrontAnchor.action.proceed_to_checkout)) {
      const refresh = button(isPolish(context.locale) ? 'Odśwież wycenę' : 'Refresh quote', () => preview(true));
      refresh.setAttribute(storefrontAnchor.attribute.action, storefrontAnchor.action.refresh_quote);
      result.replaceChildren(el('p', { role: 'alert' }, quoteCopy[context.locale].unavailable), refresh);
      return;
    }
    context.setCart(value.cart);
    context.navigate(routes.checkout[context.locale]);
  }, 'secondary');
  proceed.setAttribute(storefrontAnchor.attribute.action, storefrontAnchor.action.proceed_to_checkout);
  append(form, submit, proceed, result);
  const input = (): Cart => ({ schemaVersion: 1, configuration: config.id,
    mode: mode.value(), cadenceDays: mode.cadence(),
    lines: [...selected.entries()].map(([sku, control]) => ({ sku, quantity: Number(control.value) }))
      .filter(line => line.quantity !== 0) });
  let lastPreviewKey: string | undefined;
  function preview(force = false): void {
    const current = input();
    mode.update(current);
    const previewKey = JSON.stringify(current);
    if (!force && previewKey === lastPreviewKey) return;
    lastPreviewKey = previewKey;
    revision++;
    proceed.disabled = true;
    session.invalidateRequest();
    for (const [sku,control] of selected) {
      const product = products.find(item => item.sku === sku)!;
      const quantities = mode.value() === 'subscription' && product.permittedPurchaseModes.includes('subscription')
        ? quantityChoices(config.subscriptionOffers.classic,sku,mode.cadence()!).filter(qty => qty >= (product.minQuantity ?? 1) && qty <= config.offer.maxUnits) : [];
      control.disabled = (followsProductModes(config) && !product.permittedPurchaseModes.includes(mode.value()) && Number(control.value) === 0)
        || mode.value() === 'subscription' && quantities.length === 0 && Number(control.value) === 0;
      control.setCustomValidity(mode.value() === 'subscription' && Number(control.value) !== 0 && !quantities.includes(Number(control.value)) ? context.t('quantity_invalid') : '');
      control.max = String(mode.value() === 'subscription' ? quantities.at(-1) ?? 0 : config.offer.maxUnits);
    }
    for (const element of unitPrices.values()) element.textContent = '';
    const value = validateCart(config, current, 'checkout', products);
    if (!value.ok) { clearLiveQuote(result); result.replaceChildren(offerIssues(context,value)); return; }
    void refreshLiveQuote(context,value.cart,result,quote => {
      proceed.disabled = false;
      for (const line of quote.lines) unitPrices.get(line.sku)!.textContent = context.money(line.unitMinor);
      result.replaceChildren(fixtureQuoteSummary(context, quote));
    });
  }
  form.addEventListener('input', () => preview());
  form.addEventListener('change', () => preview());
  form.addEventListener('submit', event => {
    event.preventDefault();
    if (!form.reportValidity()) return;
    const value = validateCart(config, input(), 'checkout', products);
    if (!value.ok) { result.replaceChildren(offerIssues(context, value)); return; }
    context.setCart(value.cart);
    context.navigate(routes.cart[context.locale]);
  });
  preview();
  return form;
}

/** The offer the question was last focused for; focus moves once per offer, not on every render. */
let focusedOffer: string | undefined;
/** A refusal of "Use the selection" after a fresh validation, shown by the render that follows. */
let pendingRefusal: OfferIssue[] | undefined;

const entryAddress = () => withoutSelectionEntry(location.pathname, location.search, location.hash);

function selectionCatalogue(context: PageContext): SelectionEntryCatalogue {
  if (context.catalogueError) return 'unavailable';
  return context.catalogueSettled === false ? 'loading' : 'ready';
}

/** The entry's own refusal: the cart's texts per code. A SKU is printed only when a product has it, so a link never places its own words on the page. */
function selectionRefusal(context: PageContext, issues: readonly OfferIssue[]): HTMLElement {
  const text = (key: keyof typeof selectionEntryCopy) => selectionEntryCopy[key][context.locale];
  const known = (sku: string | undefined) => sku !== undefined && context.catalogueProducts.some(product => product.sku === sku);
  const status = el('div', { role: 'status' });
  const section = el('section', { class: 'panel selection-entry', 'aria-labelledby': 'selection-entry-refusal' },
    el('h2', { id: 'selection-entry-refusal' }, text('refusalHeading')), status);
  const details = [el('p', {}, text('refusalIntro')),
    el('ul', {}, ...issues.map(issue => el('li', {}, context.t(issue.code), issue.limit === undefined ? null : ` (${issue.limit})`,
      known(issue.sku) ? el('span', {}, ' · ', el('code', {}, issue.sku!)) : null)))];
  // Filled once attached, so the polite status announces a refusal shown on load.
  queueMicrotask(() => status.replaceChildren(...details));
  return section;
}

function selectionSummary(context: PageContext, cart: CheckoutSelection): HTMLElement {
  if (staleSelection(context.config, context.catalogueProducts, cart)) {
    return el('ul', {}, ...cart.lines.map(line => el('li', {},
      selectionLineLabel(context.catalogueProducts, line, context.locale), ' × ', line.quantity)),
    el('li', {}, context.t('purchase_mode_unavailable')));
  }
  const plan = cart.schemaVersion === 2 ? cart.subscription : undefined;
  return el('ul', {}, ...cart.lines.map(line => el('li', {}, `${selectionLineLabel(context.catalogueProducts, line, context.locale)} × ${line.quantity}`,
    'mode' in line ? ` — ${purchaseLabel(line.mode, context.locale, plan?.groups ? lineCadence(plan, line.lineKey) : undefined)}` : null)),
    plan?.groups ? null : el('li', {}, selectionMode(cart) === 'subscription'
      ? `${context.t('subscription')} · ${selectionCadence(cart)} ${context.t('days')}` : context.t('oneTime')));
}

/** Asks before a link replaces a different cart. Nothing on the page can change or check out the old cart meanwhile. */
function selectionQuestion(context: PageContext, held: CheckoutSelection, offered: CheckoutSelection): HTMLElement {
  const text = (key: keyof typeof selectionEntryCopy) => selectionEntryCopy[key][context.locale];
  const use = button(text('useSelection'), () => {
    const parsed = parseSelectionEntry(context.config, new URLSearchParams(location.search));
    const validated = parsed.kind === 'read' || parsed.kind === 'read_per_line'
      ? validateCheckoutCart(context.config, parsed.candidate, context.catalogueProducts) : undefined;
    if (validated?.ok) context.setCart(validated.selection ?? validated.cart);
    else pendingRefusal = parsed.kind === 'refused' ? parsed.issues : validated && !validated.ok ? validated.issues : [{ code: 'cart_invalid' }];
    context.navigate(entryAddress(), { replace: true });
  });
  const keep = button(text('keepCart'), () => context.navigate(entryAddress(), { replace: true }), 'secondary');
  const section = el('section', { class: 'panel selection-entry', tabindex: -1, 'aria-labelledby': 'selection-entry-question',
    'data-selection-entry-question': '' },
    el('h2', { id: 'selection-entry-question' }, text('questionHeading')), el('p', {}, text('questionIntro')),
    el('h3', {}, text('offered')), selectionSummary(context, offered),
    el('h3', {}, text('current')), selectionSummary(context, held),
    el('div', { class: 'actions' }, use, keep));
  const offer = location.search;
  // A redraw replaces the focused question; focus follows it to the new one.
  const redrawn = document.activeElement instanceof Element && document.activeElement.closest('[data-selection-entry-question]') !== null;
  if (focusedOffer !== offer || redrawn) {
    focusedOffer = offer;
    // After the shell is attached and has placed its own focus.
    queueMicrotask(() => { if (section.isConnected) section.focus(); });
  }
  return section;
}

/** Resolve the ordinary selection parameters before rendering a cart or checkout. */
export function selectionForPage(context: PageContext, page: HTMLElement): CheckoutSelection | null {
  const cart = context.getCart();
  const decision = decideSelectionEntry(context.config, { query: context.query, cart,
    products: context.catalogueProducts, catalogue: selectionCatalogue(context) });
  if (decision.kind !== 'ask') focusedOffer = undefined;
  if (decision.kind === 'wait') {
    append(page, el('p', { role: 'status' }, context.t('loading')));
    return null;
  }
  if (decision.kind === 'ask') {
    append(page, selectionQuestion(context, cart, decision.cart));
    return null;
  }
  const issues = decision.kind === 'refuse' ? decision.issues : pendingRefusal;
  pendingRefusal = undefined;
  if (issues) append(page, selectionRefusal(context, issues));
  if (decision.kind === 'apply') context.setCart(decision.cart);
  if (decision.kind === 'apply' || decision.kind === 'same' || decision.kind === 'refuse') history.replaceState(null, '', entryAddress());
  if (decision.kind === 'refuse' && context.route.key === 'checkout') {
    append(page, link(context.t('cart'), routes.cart[context.locale]));
    return null;
  }
  if (decision.kind === 'catalogue_unavailable' && cart.lines.length === 0)
    append(page, refusal(context, context.catalogueError!, context.t('applicationUnavailable')));
  return decision.kind === 'apply' ? decision.cart : cart;
}

export function cartPage(context: PageContext): HTMLElement {
  const pl = isPolish(context.locale);
  const page = el('div', {}, el('h1', {}, context.t('cart')));
  const selected = selectionForPage(context, page);
  if (selected === null) return page;
  const stale = staleSelection(context.config, context.catalogueProducts, selected);
  let cart = stale ? selected : editableCart(context.config, selected);
  accountCartPanel(context, page, () => cart.lines.length ? currentCart() : cart, selectionSummary);
  if (cart.lines.length === 0) {
    append(page, el('p', {}, context.t('cartEmpty')), link(context.t('builder'), routes.builder[context.locale]));
    return page;
  }
  const separate = cart.schemaVersion === 2 && (context.config.offer.independentRenewals || cart.subscription?.groups);
  const mode = modeFields(context, cart);
  if (separate) mode.node.hidden = true;
  mode.node.addEventListener('change', () => save(true));
  const statusLine = el('p', { role: 'status' });
  const result = el('div', { 'aria-live': 'polite' });
  const actionRow = el('div', { class: 'actions' });
  const rows = el('div', { class: 'cart-lines' });
  const quantities = new Map<string, HTMLInputElement>();
  const { action, attribute, value: valueAnchor } = storefrontAnchor;
  const rawQuotes = new Map<string, Parameters<PageContext['fragments']['checkoutSummary']>[1]>();
  const answers = new Map<string, CartAnswer>();
  const cartKey = (value: CheckoutSelection) => JSON.stringify(value);
  const session = createStarterQuoteSession({
    locale: context.locale,
    expectedCurrency: context.config.market.currency,
    onQuoteValue: (value, req) => {
      rawQuotes.set(cartKey(req), value as Parameters<PageContext['fragments']['checkoutSummary']>[1]);
    },
    onAnswer: (req, answer) => { answers.set(cartKey(req), answer); },
  });
  const expiryTimer = setInterval(() => { session.checkExpiry(); }, 1_000);
  const syncHandler = () => {
    if (!page.isConnected) {
      window.removeEventListener('openlup:quote-sync', syncHandler);
      session.dispose();
      return;
    }
    if (cart.lines.length > 0 && !staleSelection(context.config, context.catalogueProducts, cart) && inputIsQuoted()) void session.refresh(cart, { force: true });
  };
  window.addEventListener('openlup:quote-sync', syncHandler);
  context.onDispose(() => {
    clearInterval(expiryTimer);
    window.removeEventListener('openlup:quote-sync', syncHandler);
    session.dispose();
  });
  function reopen(next: CheckoutSelection): void {
    context.setCart(next);
    context.navigate(routes.cart[context.locale], { replace: true });
  }
  function renderRows(): void {
    quantities.clear();
    const rowNodes: HTMLElement[] = [];
    for (const line of cart.lines) {
      const product = context.catalogueProducts.find(item => item.sku === line.sku);
      const key = 'lineKey' in line ? line.lineKey : line.sku;
      const quantity = field(context, { name: key, label: 'quantity', type: 'number',
        value: String(line.quantity), min: product?.minQuantity ?? 1, max: context.config.offer.maxUnits });
      quantities.set(key, quantity.control as HTMLInputElement);
      quantity.control.addEventListener('change', () => save(true));
      const row = el('section', { class: 'cart-row', 'data-line-key': 'lineKey' in line ? key : undefined },
        el('h2', {}, selectionLineLabel(context.catalogueProducts, line, context.locale)), quantity.wrapper);
      if (cart.schemaVersion === 2 && 'lineKey' in line) {
        const actions = lineActions(context.config, cart, line, product, context.catalogueProducts);
        function edit(action: 'add' | 'change') {
          const latest = currentCart();
          if (latest.schemaVersion !== 2) return;
          const target = latest.lines.find(item => item.lineKey === key);
          if (target) reopen(lineActions(context.config, latest, target, product, context.catalogueProducts)[action]());
        }
        const choice = field(context, { name: `mode-${key}`, label: 'purchaseMode', type: 'select', value: actions.stale ? '' : line.mode,
          options: [...(actions.stale ? [{ value: '', text: context.t('purchase_mode_unavailable') }] : []),
            ...actions.options.map(value => ({ value, text: separate && value === 'subscription' ? context.t('subscription') : purchaseLabel(value, context.locale) }))] });
        if (actions.stale) (choice.control as HTMLSelectElement).options[0]!.disabled = true;
        choice.control.disabled = !actions.canChange;
        choice.control.setAttribute('data-line-mode', '');
        choice.control.addEventListener('change', () => edit('change'));
        append(row, choice.wrapper);
        if (separate && !actions.stale && line.mode === 'subscription') {
          const interval = field(context, { name: `interval-${key}`, label: 'cadence', type: 'select',
            value: String(lineCadence(cart.subscription, key)),
            options: context.config.offer.cadenceDays.map(days => ({ value: String(days), text: `${days} ${context.t('days')}` })) });
          interval.control.setAttribute('data-line-cadence', '');
          interval.control.addEventListener('change', () => {
            const latest = currentCart();
            if (latest.schemaVersion === 2) reopen(withPlan(context.config, latest.lines, latest.subscription,
              { key, days: Number(interval.control.value) }));
          });
          append(row, interval.wrapper);
        }
        if (actions.canAdd) {
          const add = button(`+ ${separate && actions.other === 'subscription' ? context.t('subscription') : purchaseLabel(actions.other, context.locale)}`, () => edit('add'), 'secondary');
          add.setAttribute('data-add-alternate', '');
          append(row, add);
        }
      }
      append(row, button(context.t('remove'), () => reopen(removeCartLine(context.config, cart, key)), 'secondary'));
      rowNodes.push(row);
    }
    rows.replaceChildren(...rowNodes);
  }
  renderRows();
  function currentCart(): CheckoutSelection {
    if (cart.schemaVersion === 2) return withPlan(context.config,
      cart.lines.map(line => ({ ...line, quantity: Number(quantities.get(line.lineKey)?.value) })), separate || stale ? cart.subscription : mode.cadence());
    return {
      ...cart,
      mode: mode.value(),
      cadenceDays: mode.cadence(),
      lines: cart.lines.map(line => ({ sku: line.sku, quantity: Number(quantities.get(line.sku)?.value) })),
    };
  }
  function renderQuoteView(quote: QuoteView): HTMLElement {
    const summary = el('section', { class: 'summary', 'aria-label': pl ? 'Wycena' : 'Quote summary' },
      el('h2', {}, pl ? 'Wycena' : 'Quote summary'));
    const list = el('dl', {});
    const tax = quote.derivedAmounts?.tax;
    if (quote.deliveryAmount) {
      append(list, el('div', {}, el('dt', {}, pl ? 'Dostawa' : 'Shipping'),
        el('dd', {}, formatAmount(quote.deliveryAmount, { locale: context.locale }))));
    }
    if (tax) {
      append(list, el('div', { [attribute.value]: valueAnchor.tax_amount },
        el('dt', {}, pl ? 'Podatek' : 'Tax'),
        el('dd', {}, formatAmount(tax, { locale: context.locale }))));
    }
    append(list, el('div', { class: 'payable-total', [attribute.value]: valueAnchor.payable_total },
      el('dt', {}, pl ? 'Razem' : 'Total'),
      el('dd', {}, formatAmount(quote.total, { locale: context.locale }))));
    if (quote.recurringTotal && !(cart.schemaVersion === 2 && cart.subscription?.groups)) {
      append(list, el('div', {}, el('dt', {}, pl ? 'Kolejna dostawa' : 'Next delivery'),
        el('dd', {}, formatAmount(quote.recurringTotal, { locale: context.locale }))));
    }
    append(summary, list);
    if (quote.disclosures.length > 0) {
      append(summary, el('ul', {}, ...quote.disclosures.map(d =>
        el('li', {}, d.summary, ...(d.recurringAmount ? [' ', formatAmount(d.recurringAmount, { locale: context.locale })] : [])))));
    }
    return summary;
  }
  function renderSnapshot(): void {
    const snapshot = session.getSnapshot();
    const localValid = validateCheckoutCart(context.config, cart, context.catalogueProducts).ok;
    const presentation = deriveQuotePresentation(cart, localValid, snapshot);
    if (presentation.anchor) {
      statusLine.setAttribute(attribute.state, presentation.anchor);
      statusLine.textContent = checkoutStateCopy[presentation.anchor]?.[context.locale] ?? presentation.anchor;
    } else {
      statusLine.removeAttribute(attribute.state);
      statusLine.textContent = '';
    }
    const rawQuote = rawQuotes.get(cartKey(cart));
    if (presentation.transportError || presentation.anchor === storefrontAnchor.state.quote_unavailable) {
      result.replaceChildren(el('p', {}, answers.get(cartKey(cart))?.explanation
        ?? (snapshot.errorCode && isQuoteRefusalCode(snapshot.errorCode)
          ? quoteRefusalCopy[context.locale][snapshot.errorCode] : quoteCopy[context.locale].unavailable)));
    } else if (snapshot.status === 'loading' || snapshot.status === 'refreshing') {
      result.replaceChildren(el('p', {}, quoteCopy[context.locale].loading));
    } else if (presentation.showTotals && snapshot.quote) {
      result.replaceChildren(...shortageNotes(context, answers.get(cartKey(cart))?.stock, false),
        rawQuote ? fixtureQuoteSummary(context, rawQuote) : renderQuoteView(snapshot.quote));
    } else {
      result.replaceChildren();
    }
    const offeredButtons: HTMLElement[] = [
      button(context.t('update'), () => { void save(true, true); }),
    ];
    for (const offer of presentation.offers) {
      if (offer === storefrontAnchor.action.proceed_to_checkout) {
        const proceed = button(context.t('checkout'), () => {
          const checked = session.checkExpiry();
          if (checked.status === 'current' && checked.quote && inputIsQuoted() && save(false)) context.navigate(routes.checkout[context.locale]);
        });
        proceed.setAttribute(storefrontAnchor.attribute.action, storefrontAnchor.action.proceed_to_checkout);
        offeredButtons.push(proceed);
      } else if (offer === action.refresh_quote) {
        const refresh = button(pl ? 'Odśwież wycenę' : 'Refresh quote', () => {
          void resolveFixtureQuoteAction(action.refresh_quote).then(() => session.refresh(cart, { force: true }));
        }, presentation.anchor === storefrontAnchor.state.quote_ready ? 'secondary' : undefined);
        refresh.setAttribute(attribute.action, action.refresh_quote);
        offeredButtons.push(refresh);
      } else if (offer === action.sign_in) {
        const signInBtn = button(context.t('signIn'), () => {
          void resolveFixtureQuoteAction(action.sign_in).then(() => session.refresh(cart, { force: true }));
        });
        signInBtn.setAttribute(attribute.action, action.sign_in);
        offeredButtons.push(signInBtn);
      } else if (offer === action.edit_selection) {
        const editBtn = button(pl ? 'Uaktualnij wybór' : 'Edit selection', () => {
          void resolveFixtureQuoteAction(action.edit_selection).then(() => {
            if (!document.querySelector('[data-openlup-fixture-banner]')) {
              context.navigate(routes.builder[context.locale]);
              return;
            }
            const next = defaultSellableCart(context.config, selectionMode(cart), selectionCadence(cart));
            cart = next;
            context.setCart(next);
            renderRows();
            return session.refresh(next, { force: true });
          });
        });
        editBtn.setAttribute(attribute.action, action.edit_selection);
        offeredButtons.push(editBtn);
      } else if (offer === action.choose_purchase_mode) {
        const modeBtn = button(pl ? 'Potwierdź tryb zakupu' : 'Choose purchase mode', () => {
          void resolveFixtureQuoteAction(action.choose_purchase_mode).then(() => session.refresh(cart, { force: true }));
        });
        modeBtn.setAttribute(attribute.action, action.choose_purchase_mode);
        offeredButtons.push(modeBtn);
      }
    }
    offeredButtons.push(button(context.t('demoReset'), () => {
      context.setCart(emptyCart(context.config));
      context.navigate(routes.cart[context.locale], { replace: true });
    }, 'secondary'));
    actionRow.replaceChildren(...offeredButtons);
  }
  /** The quote on the page is for `cart`. The fields can already hold another selection. */
  function inputIsQuoted(): boolean {
    const value = validateCheckoutCart(context.config, currentCart(), context.catalogueProducts);
    return value.ok && cartKey(value.selection ?? value.cart) === cartKey(cart);
  }
  function save(showTotal: boolean, force = false): boolean {
    const next = currentCart();
    const value = validateCheckoutCart(context.config, next, context.catalogueProducts);
    if (!value.ok) {
      cart = next;
      session.invalidateRequest();
      result.replaceChildren(offerIssues(context, value));
      return false;
    }
    cart = value.selection ?? value.cart;
    context.setCart(cart);
    if (showTotal) void session.refresh(cart, force ? { force: true } : undefined);
    return true;
  }
  session.subscribe(renderSnapshot);
  // An edit withdraws the quote at once, also one still on its way. The finished edit asks for its own.
  for (const fields of [rows, mode.node]) fields.addEventListener('input', () => {
    if (inputIsQuoted()) void session.refresh(cart);
    else session.invalidateRequest();
  });
  append(page, statusLine, rows, mode.node, actionRow, result,
    context.catalogueError ? refusal(context, context.catalogueError, context.t('applicationUnavailable')) : null,
    link(context.t('builder'), routes.builder[context.locale]));
  renderSnapshot();
  save(true);
  return page;
}

function modeFields(context: PageContext, cart: CheckoutSelection) {
  const required = followsProductModes(context.config);
  const mode = field(context, { name: 'mode', label: 'purchaseMode', type: 'select', value: selectionMode(cart),
    options: [{ value: 'one_time', text: context.t('oneTime') }, { value: 'subscription', text: context.t('subscription') }] });
  const cadence = field(context, { name: 'cadenceDays', label: 'cadence', type: 'select',
    value: String(selectionCadence(cart) ?? context.config.offer.defaultCadenceDays),
    options: context.config.offer.cadenceDays.map(days => ({ value: String(days), text: `${days} ${context.t('days')}` })) });
  function changed(): void {
    cadence.wrapper.hidden = mode.control.value !== 'subscription';
    cadence.control.disabled = mode.control.value !== 'subscription';
  }
  if (cart.schemaVersion === 2) {
    mode.wrapper.hidden = true;
    cadence.control.setAttribute('data-plan-cadence', '');
  }
  const node = el('fieldset', {}, el('legend', {}, context.t('purchaseMode')), mode.wrapper, cadence.wrapper);
  let heldMode = selectionMode(cart);
  const value = () => mode.control.value === 'subscription' ? 'subscription' as const
    : mode.control.value === 'one_time' ? 'one_time' as const : heldMode;
  function update(current: CheckoutSelection) {
    if (!required) return;
    if (current.schemaVersion === 2) {
      mode.wrapper.remove();
      if (!current.subscription || staleSelection(context.config, context.catalogueProducts, current)) cadence.wrapper.remove();
      return;
    }
    heldMode = current.mode;
    const modes = cartModes(context.config, context.catalogueProducts, current.lines);
    const stale = !modes.includes(current.mode);
    mode.control.replaceChildren(...(stale ? [el('option', { value: '', selected: true, disabled: true }, context.t('purchase_mode_unavailable'))] : []),
      ...modes.map(item => el('option', { value: item, selected: item === current.mode },
        context.t(item === 'subscription' ? 'subscription' : 'oneTime'))));
    mode.control.disabled = !modes.length;
    changed();
  }
  mode.control.addEventListener('change', changed);
  changed();
  update(cart);
  return { node, update, value,
    cadence: () => value() === 'subscription' ? Number(cadence.control.value) : null };
}

export function offerIssues(context: PageContext, result: Extract<OfferResult, { ok: false }>): HTMLElement {
  return el('div', { class: 'validation', role: 'status' }, el('p', {}, context.t('invalidOffer')),
    el('ul', {}, ...result.issues.map(issue => el('li', {}, context.t(issue.code),
      issue.limit === undefined ? null : ` (${issue.limit})`, issue.sku ? ` · ${issue.sku}` : null))));
}

function rules(context: PageContext): HTMLElement {
  const offer = context.config.offer;
  return el('aside', { class: 'panel small' }, el('h2', {}, context.t('offerRules')),
    el('p', {}, `${context.t('minUnits')}: ${offer.minUnits} · ${context.t('maxUnits')}: ${offer.maxUnits}`));
}
