import type { BundleCard, Locale, PurchaseMode, StoreConfig } from './config.ts';
import { selectionRestriction, smallestCart, bundleContents, checkoutSubscriptionOfferVersion, emptyCart, parseCart, parseCheckoutCart, validateCart, type CartLine, type CheckoutSelection, type OfferQuote, type PurchaseSelection } from './offer.ts';
import type { StarterCatalogueItem } from './catalogue-products.ts';
import { buildSelectionEntryPath, routes } from './route-table.ts';
import { sellsMode } from './subscription-offer.ts';
import { browserIdentifierUnavailable, createBrowserIdentifier } from './transport.ts';

export interface BrowserCart {
  get(): CheckoutSelection;
  set(cart: CheckoutSelection): void;
  clear(): void;
  reconcile(): void;
  close(): void;
}

/** Whether two selections are the same choice; a reload rebuilds a stored cart with its fields in another order. */
export function sameCart(left: CheckoutSelection, right: CheckoutSelection): boolean {
  const ordered = (value: unknown) => JSON.stringify(value, (_key, item: unknown) => item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b))) : item);
  return ordered(left) === ordered(right);
}

export function createBrowserCart(config: StoreConfig, notice: (kind: 'storageUnavailable' | 'cartReset' | 'storageChanged') => void,
  products?: () => readonly StarterCatalogueItem[] | undefined): BrowserCart {
  const key = `neutral-store:cart:v1:${config.id}`;
  let current: CheckoutSelection = emptyCart(config);
  let storage: Storage | null = null;
  try { storage = window.localStorage; } catch { notice('storageUnavailable'); }

  function read(raw: string | null): CheckoutSelection {
    if (raw === null) return emptyCart(config);
    try {
      const candidate: unknown = JSON.parse(raw), catalogue = products?.();
      if (typeof candidate === 'object' && candidate && 'schemaVersion' in candidate && candidate.schemaVersion === 2) {
        const saved = parseCheckoutCart(config.id, candidate);
        if (saved.ok && saved.selection && config.offer.purchaseSelectionVersion === 2) return saved.selection;
        notice('cartReset');
        return emptyCart(config);
      }
      const parsed = parseCart(config.id, candidate);
      // A linked catalogue can change or still be loading. Keep affected lines
      // editable without ever treating a restored draft as an accepted quote.
      if (products && !catalogue && parsed.ok) return parsed.cart;
      const result = validateCart(config, candidate, 'checkout', catalogue);
      if (result.ok) return result.cart;
      if (result.selection) return result.selection;
      if (products && parsed.ok && result.issues.some(issue => issue.code === 'unknown_sku'
        || issue.code === 'purchase_mode_unavailable' || issue.code === 'quantity_invalid')) return parsed.cart;
      // An empty saved cart is valid application state, although it cannot be checked out.
      if (typeof candidate === 'object' && candidate !== null
        && 'configuration' in candidate && candidate.configuration === config.id
        && 'lines' in candidate && Array.isArray(candidate.lines) && candidate.lines.length === 0) {
        return emptyCart(config);
      }
    } catch { /* Damaged browser data never becomes checkout input. */ }
    notice('cartReset');
    return emptyCart(config);
  }

  try { current = read(storage?.getItem(key) ?? null); }
  catch { storage = null; notice('storageUnavailable'); }

  function changed(event: StorageEvent): void {
    if (event.key !== key || event.storageArea !== storage) return;
    current = read(event.newValue);
    notice('storageChanged');
  }
  window.addEventListener('storage', changed);

  return {
    get: () => structuredClone(current),
    reconcile() { current = read(JSON.stringify(current)); },
    set(cart) {
      current = structuredClone(cart);
      try { storage?.setItem(key, JSON.stringify(current)); }
      catch { storage = null; notice('storageUnavailable'); }
    },
    clear() {
      current = emptyCart(config);
      try { storage?.removeItem(key); }
      catch { storage = null; notice('storageUnavailable'); }
    },
    close: () => window.removeEventListener('storage', changed),
  };
}

export function supportsDiscountCode(cart: CheckoutSelection, config: StoreConfig) {
  if (config.purchase.taxBasis === 'tax_exclusive' || !cart.lines.length) return false;
  return cart.schemaVersion === 1 ? cart.mode === 'one_time'
    : !cart.subscription && cart.lines.every(line => line.mode === 'one_time' && !line.bundle);
}

export function selectionMode(cart: CheckoutSelection) {
  return cart.schemaVersion === 2 ? (cart.subscription ? 'subscription' : 'one_time') : cart.mode;
}

export function selectionCadence(cart: CheckoutSelection) {
  return cart.schemaVersion === 2 ? cart.subscription?.cadenceDays ?? null : cart.cadenceDays;
}

type Line = PurchaseSelection['lines'][number];

function newLineKey(): string {
  const key = createBrowserIdentifier();
  if (!key) throw new Error(browserIdentifierUnavailable);
  return key;
}

export { purchaseLabel, shortageText } from './offer.ts';

/** Only the cart editor opts a fresh selection into line modes. The order and its replay keep their wire version. */
export function editableCart(config: StoreConfig, cart: CheckoutSelection): CheckoutSelection {
  // The US editor accepts explicit mixed selections. A single-mode cart still uses its original checkout.
  if (config.offer.purchaseSelectionVersion !== 2 || config.purchase.taxBasis === 'tax_exclusive'
    || cart.schemaVersion === 2 || !cart.lines.length) return cart;
  return withPlan(config, cart.lines.map(line => ({ ...line, mode: cart.mode, lineKey: newLineKey() })), cart.cadenceDays);
}

type Plan = PurchaseSelection['subscription'];

export function lineCadence(plan: Plan, key: string) {
  return plan?.groups?.find(group => group.lineKeys.includes(key))?.cadenceDays ?? plan?.cadenceDays;
}

/** Preserve existing intervals through quantity, mode and bundle edits.
 * A single remaining interval uses the original one-plan representation. */
export function withPlan(config: StoreConfig, lines: Line[], plan?: number | null | Plan,
  change?: { key: string; days: number }): PurchaseSelection {
  const result: PurchaseSelection = { schemaVersion: 2, configuration: config.id, lines };
  const batches = new Map<number, string[]>();
  for (const { lineKey, mode } of lines) {
    if (mode !== 'subscription') continue;
    const days = change?.key === lineKey ? change.days : typeof plan === 'number' ? plan
      : lineCadence(plan ?? undefined, lineKey) ?? config.offer.defaultCadenceDays;
    const batch = batches.get(days) ?? [];
    batch.push(lineKey);
    batches.set(days, batch);
  }
  const groups = [...batches].sort(([a],[b]) => a - b).map(([cadenceDays, lineKeys]) => ({ cadenceDays, lineKeys }));
  if (groups.length) result.subscription = { offerVersion: checkoutSubscriptionOfferVersion,
    cadenceDays: groups[0]!.cadenceDays, ...(groups.length > 1 ? { groups } : {}) };
  return result;
}

const bothModes: readonly PurchaseMode[] = ['one_time', 'subscription'];

/** Offer only the modes the products permit: always in a store that sells one mode, else with the alignment requirement. */
export function followsProductModes(config: StoreConfig) {
  return !!config.purchase.deliveryAlignment || !bothModes.every(mode => sellsMode(config, mode));
}

function permits(products: readonly StarterCatalogueItem[], sku: string, mode: PurchaseMode) {
  return products.some(product => product.sku === sku && product.permittedPurchaseModes.includes(mode));
}

/** A single-mode draft needs a common mode across its selected products. */
export function cartModes(config: StoreConfig, products: readonly StarterCatalogueItem[], lines: readonly CartLine[]) {
  if (!followsProductModes(config)) return bothModes;
  return bothModes.filter(mode => lines.length ? lines.every(line => permits(products, line.sku, mode))
    : products.some(product => product.permittedPurchaseModes.includes(mode)));
}

function linePermits(config: StoreConfig, products: readonly StarterCatalogueItem[], line: Line, mode: PurchaseMode) {
  if (!line.bundle) return permits(products, line.sku, mode);
  const card = bundleCards(config).find(item => item.code === line.bundle.code);
  return !!card?.permittedPurchaseModes.includes(mode)
    && bundleContents(card, line.bundle)?.every(item => permits(products, item.sku, mode)) === true;
}

export function staleSelection(config: StoreConfig, products: readonly StarterCatalogueItem[], cart: CheckoutSelection) {
  if (!followsProductModes(config)) return false;
  return cart.schemaVersion === 1 ? !cartModes(config, products, cart.lines).includes(cart.mode)
    : cart.lines.some(line => !linePermits(config, products, line, line.mode));
}

/** A mode change preserves identity. Adding another unit in a different mode creates a separate line. */
export function lineActions(config: StoreConfig, cart: PurchaseSelection, line: Line, product?: StarterCatalogueItem,
  products: readonly StarterCatalogueItem[] = product ? [product] : []) {
  const other: Line['mode'] = line.mode === 'subscription' ? 'one_time' : 'subscription';
  const card = !followsProductModes(config) && line.bundle ? bundleCards(config).find(item => item.code === line.bundle.code) : undefined;
  const existing = !line.bundle ? cart.lines.find(item => item.sku === line.sku && item.mode === other) : undefined;
  const cadence = cart.subscription;
  const stale = followsProductModes(config) && !linePermits(config, products, line, line.mode);
  const canChange = followsProductModes(config) ? linePermits(config, products, line, other)
    : (card ?? product)?.permittedPurchaseModes.includes(other) === true;
  const options = followsProductModes(config)
    ? [...(stale ? [] : [line.mode]), ...(canChange ? [other] : [])] : [line.mode, other];
  const canAdd = !stale && canChange && !existing;
  return {
    other, options, stale, canChange, canAdd,
    add: () => followsProductModes(config) && !canAdd ? cart : withPlan(config, [...cart.lines, { ...line, lineKey: newLineKey(), mode: other,
      quantity: product?.minQuantity ?? 1 }], cadence),
    change: () => followsProductModes(config) && !canChange ? cart : withPlan(config, cart.lines.flatMap(item => {
      if (item.lineKey === existing?.lineKey) return [{ ...item, quantity: item.quantity + line.quantity }];
      if (item.lineKey !== line.lineKey) return [item];
      return existing ? [] : [{ ...item, mode: other }];
    }), cadence),
  } as const;
}

export function removeCartLine(config: StoreConfig, cart: CheckoutSelection, key: string): CheckoutSelection {
  if (cart.lines.length === 1) return emptyCart(config);
  if (cart.schemaVersion === 1) return { ...cart, lines: cart.lines.filter(line => line.sku !== key) };
  return withPlan(config, cart.lines.filter(line => line.lineKey !== key), cart.subscription);
}

export function bundleCards(config: StoreConfig): readonly BundleCard[] {
  if (config.offer.bundleSales === false || config.offer.purchaseSelectionVersion !== 2) return [];
  const configured = config.offer.bundleOffers ?? [];
  const cards = configured.some(card => card.nativeVersions) ? configured.filter(card => !card.nativeVersions) : configured;
  if (config.purchase.taxBasis === 'tax_exclusive') {
    if (selectionRestriction(config, true, false)) return [];
    return cards.filter(card => card.permittedPurchaseModes.includes('subscription'))
      .map(card => ({ ...card, permittedPurchaseModes: ['subscription'] }));
  }
  if (!config.quote.acquisition.enabled) return cards;
  return cards.filter(card => card.permittedPurchaseModes.includes('one_time'))
    .map(card => ({ ...card, permittedPurchaseModes: ['one_time'] }));
}

/** Listing one mode exposes every slot, so every advertised option must support it. */
export function saleBundleCards(config: StoreConfig, products: readonly StarterCatalogueItem[]): readonly BundleCard[] {
  const cards = bundleCards(config);
  if (!followsProductModes(config)) return cards;
  return cards.flatMap(card => {
    const skus = 'groups' in card.contents ? card.contents.groups.flatMap(group => group.skus)
      : card.contents.map(part => part.sku);
    const permittedPurchaseModes = card.permittedPurchaseModes.filter(mode => skus.every(sku => permits(products, sku, mode)));
    if (!permittedPurchaseModes.length) return [];
    return permittedPurchaseModes.length === card.permittedPurchaseModes.length ? [card] : [{ ...card, permittedPurchaseModes }];
  });
}

/** Each select represents one slot. Equal SKUs become one choice with a quantity. */
export function bundleSlots(card: BundleCard) {
  if (!('groups' in card.contents)) return [];
  const { groups, limits } = card.contents;
  return groups.flatMap(({ quantity, skus }) => {
    // Each select starts on its first option. Fill within each SKU's cap before defaulting to the next.
    let index = 0, used = 0;
    return Array.from({ length: quantity }, () => {
      if (limits && used >= limits[skus[index]!]!) { index++; used = 0; }
      used++;
      return index ? [...skus.slice(index), ...skus.slice(0, index)] : skus;
    });
  });
}

export function bundleChoices(slots: readonly string[]) {
  const choices: CartLine[] = [];
  for (const sku of slots) {
    const item = choices.find(line => line.sku === sku);
    if (item) item.quantity++;
    else choices.push({ sku, quantity: 1 });
  }
  return choices;
}

export function addBundle(config: StoreConfig, cart: CheckoutSelection, card: BundleCard,
  mode: PurchaseMode, slots: readonly string[]): PurchaseSelection | undefined {
  const choices = bundleChoices(slots);
  const bundle = { code: card.code, ...(choices.length ? { choices } : {}) };
  const offered = bundleCards(config).find(item => item.code === card.code);
  if (!offered || !offered.permittedPurchaseModes.includes(mode) || !bundleContents(offered, bundle)) return;
  const current = editableCart(config, cart);
  const box = { bundle, mode, quantity: 1, lineKey: newLineKey() };
  if (current.schemaVersion === 2) return withPlan(config, [...current.lines, box], current.subscription);
  // Only an explicit box addition upgrades a US single-mode cart. Never reinterpret a recurring line as an extra.
  if (current.lines.length && current.mode !== 'one_time') return;
  const extras = current.lines.map(({ sku, quantity }) => ({ sku, quantity, mode: current.mode, lineKey: newLineKey() }));
  return withPlan(config, [box, ...extras], current.cadenceDays);
}

export function selectionLineLabel(products: readonly StarterCatalogueItem[], line: CartLine | Line, locale: Locale) {
  if (!('bundle' in line) || !line.bundle) return lineProductLabel(products, line.sku, locale);
  const names = line.bundle.choices?.map(choice => `${choice.quantity} × ${lineProductLabel(products, choice.sku, locale)}`);
  return [line.bundle.code, ...(names ?? [])].join(' · ');
}

export function addProduct(config: StoreConfig, cart: CheckoutSelection, product: StarterCatalogueItem, quantity: number,
  explicitMode?: PurchaseMode) {
  const { sku, permittedPurchaseModes } = product;
  if (explicitMode !== undefined) {
    if (!permittedPurchaseModes.includes(explicitMode)) return cart;
    if (cart.schemaVersion === 1 && cart.lines.length > 0 && cart.mode !== explicitMode) return cart;
  }
  if (cart.schemaVersion === 2) {
    const mode: PurchaseMode = explicitMode ?? (config.offer.leadingMode === 'subscription'
      ? (permittedPurchaseModes.includes('subscription') ? 'subscription' : 'one_time')
      : (permittedPurchaseModes.includes('one_time') ? 'one_time' : 'subscription'));
    const line = cart.lines.find(item => item.sku === sku && item.mode === mode);
    if (line) line.quantity += quantity;
    else cart.lines.push({ sku, quantity, mode, lineKey: newLineKey() });
    return withPlan(config, cart.lines, cart.subscription);
  }
  if (!cart.lines.length) {
    if (explicitMode !== undefined) {
      cart.mode = explicitMode;
      cart.cadenceDays = cart.mode === 'subscription' ? config.offer.defaultCadenceDays : null;
    } else if (!permittedPurchaseModes.includes(cart.mode)) {
      cart.mode = permittedPurchaseModes[0]!;
      cart.cadenceDays = cart.mode === 'subscription' ? config.offer.defaultCadenceDays : null;
    }
  }
  const previous = cart.lines.find(item => item.sku === sku);
  if (previous) previous.quantity += quantity;
  else cart.lines.push({ sku, quantity });
  return cart;
}

export function quoteLineLabel(products: readonly StarterCatalogueItem[], selection: PurchaseSelection | undefined,
  line: OfferQuote['lines'][number], locale: Locale) {
  const name = lineProductLabel(products, line.sku, locale);
  const parent = selection?.lines.find(item => item.lineKey === line.bundleLineKey);
  return parent?.bundle ? `${parent.bundle.code} #${line.bundleIndex} · ${name}` : name;
}

export function lineProductLabel(products: readonly StarterCatalogueItem[], sku: string, locale: Locale): string {
  const product = products.find(item => item.sku === sku);
  return product?.variantTitle ? `${product.variantTitle} · ${sku}` : product?.name[locale] ?? sku;
}

/** Opens the cart with the smallest purchase of a product that the store sells, or the plain cart when there is none. */
export function purchaseHref(config: StoreConfig, product: StarterCatalogueItem, locale: Locale): string {
  const modes = config.offer.leadingMode === 'subscription' && product.permittedPurchaseModes.includes('subscription')
    ? (['subscription', ...product.permittedPurchaseModes.filter(mode => mode !== 'subscription')] as const)
    : product.permittedPurchaseModes;
  const offer = modes.map(mode => smallestCart(config, product, mode)).find(result => result.ok);
  if (!offer) return routes.cart[locale];
  const { mode, cadenceDays, lines: [line] } = offer.cart, href = buildSelectionEntryPath(locale, mode, line!.sku, line!.quantity);
  return cadenceDays === null ? href : `${href}&cadence=${cadenceDays}`;
}

export { selectCatalogueProduct } from './catalogue-products.ts';
