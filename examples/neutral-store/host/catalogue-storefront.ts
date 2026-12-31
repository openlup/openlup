import * as accountSchemas from '../shared/account-operation-schemas.ts';
import { projectPublishedCatalogOfferPage, readPostgresCatalogMembershipPage, readPostgresCatalogStorefrontPage,
  type CatalogMembershipCursor, type CatalogMembershipItem, type CatalogSkuRevisionRef, type PublishedCatalogOfferPage } from '@openlup/platform/catalog';
import type { PgQueryExecutor, PostgresRoleFreeTransactionLane } from '@openlup/platform/data';
import { createPostgresCommercePriceAuthorityReadPort } from '@openlup/platform/commerce/server/postgres';
import { createPostgresStockAvailability, type NewPurchaseStockRow } from '@openlup/platform/inventory';
import { CommercePriceAuthorityError, createCommercePriceAuthorityPort } from '@openlup/platform/pricing';
import type { PurchaseMode, StoreConfig } from '../shared/config.ts';
import type { StarterCatalogueItem } from '../shared/catalogue-products.ts';
import { bindCatalogueOffers, canCheckoutSubscriptionSku, checkoutSubscriptionOfferVersion, recurringCheckoutChoices,
  starterQuoteCatalogMaxItems, type Cart, type StockShortage } from '../shared/offer.ts';
import { mapStarterPresentation } from '../shared/catalogue-presentation.ts';
import { recurringTemplateRule, recurringTemplateVersion } from '../shared/subscription-offer.ts';
import { editorProducts, starterCatalogue } from './editor-catalogue.ts';
import type { ActionBinding, ActionContext } from './bindings.ts';

const positiveInt32 = (value: number) => Number.isInteger(value) && value > 0 && value <= 2_147_483_647;

export function readStarterProducts(page: PublishedCatalogOfferPage, config: StoreConfig, members: ReadonlySet<string> = new Set()) {
  const products: StarterCatalogueItem[] = [];
  const exclusions: Array<{ code: 'starter_catalogue_presentation_invalid' | 'starter_catalogue_one_time_required'
    | 'starter_catalogue_price_missing' | 'starter_catalogue_price_basis_unsupported'; subject: string }> = [];
  for (const { slug, presentation, attributes, skus } of page.products) {
    const copy = mapStarterPresentation(presentation);
    for (const { skuCode: sku, title: variantTitle, price: { oneTime, subscription }, netContent, primaryUnitIdentifier, minQuantity,
      attributes: variantAttributes, sell } of skus) {
      if (!copy) { exclusions.push({ code: 'starter_catalogue_presentation_invalid', subject: sku }); continue; }
      if (!sell.oneTime) { exclusions.push({ code: 'starter_catalogue_one_time_required', subject: sku }); continue; }
      if (!oneTime) { exclusions.push({ code: 'starter_catalogue_price_missing', subject: sku }); continue; }
      const expectedBasis = config.purchase.taxBasis ?? 'tax_inclusive';
      if (oneTime.amountBasis !== expectedBasis || oneTime.currency !== config.market.currency || !positiveInt32(oneTime.amountMinor)) {
        exclusions.push({ code: 'starter_catalogue_price_basis_unsupported', subject: sku }); continue;
      }
      if (!positiveInt32(minQuantity)) continue;
      const permittedPurchaseModes: PurchaseMode[] = ['one_time'];
      const template = members.has(sku) && sell.subscription && !Object.hasOwn(config.subscriptionOffers.classic.bySku, sku)
        ? recurringCheckoutChoices(config, minQuantity) : undefined;
      const recurring = template && minQuantity <= template.maxQuantity && expectedBasis === 'tax_inclusive'
        && subscription?.amountBasis === expectedBasis && subscription.currency === config.market.currency && positiveInt32(subscription.amountMinor)
        ? { ...template, unitPrice: { amountMinor: subscription.amountMinor, currency: subscription.currency } } : undefined;
      if (recurring || sell.subscription && canCheckoutSubscriptionSku(config, sku, minQuantity)) permittedPurchaseModes.push('subscription');
      products.push({ ...copy, slug, sku, variantTitle, minQuantity, attributes: { ...attributes, ...variantAttributes },
        physical: { netContent, primaryUnitIdentifier }, unitPrice: { amountMinor: oneTime.amountMinor, currency: oneTime.currency },
        permittedPurchaseModes, ...(recurring && { recurring }) });
    }
  }
  return { products, exclusions };
}

export function publishedToStarterProducts(page: PublishedCatalogOfferPage, config: StoreConfig): StarterCatalogueItem[] {
  return readStarterProducts(page, config).products;
}

const pageSize = 24;
const readFix = 'Check PostgreSQL reachability, TLS, driver, runtime login and grants, installed migrations, and resolveCatalogue connectivity. Reread the same SKU.';
const pageFix = 'Reduce active sellable SKUs through the catalogue workflow, then reread and quote.';
const fixes = {
  starter_catalogue_presentation_invalid: ['presentation', 'The published title or local media reference does not fit the starter presentation.',
    'Correct the published copy and local media reference using the starter presentation shape.',
    'Publish through the catalogue workflow and reread the same SKU.'],
  starter_catalogue_one_time_required: ['sell.oneTime', 'The starter lists only SKUs sellable for one-time purchase.',
    'Make the SKU sellable for one-time purchase through the catalogue workflow.',
    'Reread the same SKU.'],
  starter_catalogue_price_missing: ['price.oneTime', 'The SKU has no effective one-time price.',
    'Set an effective gross one-time price through the authorized price action.',
    'Reread the SKU and repeat its server quote.'],
  starter_catalogue_price_basis_unsupported: ['price.oneTime', 'The effective one-time price does not fit the configured gross market.',
    'Correct the effective gross one-time price through the authorized price action.',
    'Reread the SKU and repeat its server quote.'],
} as const;
const failure = (code: string, message: string, cause?: unknown) =>
  Object.defineProperty({ ok: false as const, code, message, status: 503 as const }, 'cause', { value: cause });

async function members(db: PgQueryExecutor, offerVersion: string, expectedHead?: string) {
  let cursor: CatalogMembershipCursor | null = null;
  const items = new Map<string, CatalogMembershipItem>();
  do {
    const page = await readPostgresCatalogMembershipPage(db, { offerVersion, cursor, mode: 'subscription', limit: 100 });
    if ('outcome' in page) {
      // The membership reader reports an unpublished offer as an invalid first page.
      if (!cursor && page.outcome === 'validation_issue') return items;
      throw new Error(page.reason);
    }
    if (page.protocol === 'legacy') return items;
    if (expectedHead && page.headDigest !== expectedHead) throw new Error('catalog_publication_head_moved');
    for (const item of page.items) items.set(item.skuId, item);
    cursor = page.nextCursor;
    if (items.size > starterQuoteCatalogMaxItems || cursor && items.size === starterQuoteCatalogMaxItems)
      throw new Error('starter_catalogue_page_limit');
  } while (cursor);
  return items;
}

const sameRevision = (a: CatalogSkuRevisionRef, b: CatalogSkuRevisionRef) => a.skuId === b.skuId
  && a.revisionId === b.revisionId && a.revision === b.revision && a.digest === b.digest;

/** Use the caller's connection, including inside the existing editor write transaction.
 * Storefront pages already certify classic membership and supply its publication head. */
export async function readRecurringVariants(db: PgQueryExecutor, config: StoreConfig, classicHead?: string) {
  if (config.purchase.taxBasis === 'tax_exclusive') return [];
  const template = await members(db, recurringTemplateVersion, classicHead);
  if (!template.size) return [];
  const classic = classicHead ? undefined : await members(db, checkoutSubscriptionOfferVersion);
  const { rows } = await db.query(`SELECT id, sku, min_order_qty FROM public.catalog_skus
    WHERE id=ANY($1::uuid[]) AND status='active' AND sellable_standalone AND sellable_in_subscription
      AND NOT is_addon AND publication_facts->'isAddon'='false'::jsonb
      AND to_jsonb(min_order_qty)=publication_facts->'minQuantity'`, [[...template.keys()]]);
  return rows.flatMap(({ id, sku, min_order_qty: minQuantity }) => {
    const item = typeof id === 'string' && template.get(id);
    if (!item || !item.sellableStandalone || sku !== item.skuCode || typeof minQuantity !== 'number'
      || !recurringTemplateRule(config.subscriptionOffers.classic, minQuantity)) return [];
    if (classic) {
      const current = classic.get(item.skuId);
      if (!current || !sameRevision(current.skuRevision, item.skuRevision)) return [];
    }
    const copy = mapStarterPresentation(item.presentation);
    return copy ? [{ sku: item.skuCode, variantId: item.skuId, productSlug: item.productSlug,
      name: copy.name, minQuantity, revision: item.skuRevision }] : [];
  });
}

/** The draft writer holds the catalogue lock until commit. Reissuing the same
 * facts can restore a digest while changing the issued revision. */
export async function assertRecurringRevisions(db: PgQueryExecutor, config: StoreConfig,
  pins: readonly (readonly [string, CatalogSkuRevisionRef])[]) {
  if (!pins.length) return;
  const variants = await readRecurringVariants(db, config);
  if (pins.some(([sku, revision]) => !variants.some(item => item.sku === sku && sameRevision(item.revision, revision)))) {
    throw new Error('starter_quote_refresh_required');
  }
}

/** Alignment holds a renewal until its order has a delivered parcel, so a store must also be able to prepare parcels. */
export async function automaticAlignmentAvailable(db: { query(sql: string): Promise<{ rows: Record<string, unknown>[] }> }) {
  const { rows } = await db.query(`SELECT public.subscription_delivery_alignment_get_mode() AS mode,
    EXISTS (SELECT FROM public.fulfillment_ports WHERE routable) AS parcels`);
  return rows[0]?.mode === 'auto_align' && rows[0]?.parcels === true;
}

type Transactions = Pick<PostgresRoleFreeTransactionLane<PgQueryExecutor>, 'run'>;
type OfferContext = Pick<ActionContext, 'config' | 'quoteProducts' | 'recurringRevisions'>;
type QuotedOffer = { cart: Cart; unitMinor: number; firstOrderPercent?: number };
/** The first cart of a product that a new buyer's quote accepts at this instant, with its unit price. */
type ReadOffer = (db: PgQueryExecutor, context: OfferContext, product: StarterCatalogueItem, mode: PurchaseMode, atTime: string,
  current?: number) => Promise<QuotedOffer | undefined>;
type PublishedOffers = Partial<Record<PurchaseMode, QuotedOffer & { inStock: boolean }>>;
interface CurrentOffer {
  /** Effective prices. A mode without one is absent, and all are in a tax-exclusive store, which cannot change them by command. */
  unitMinor?: Partial<Record<PurchaseMode, number>>;
  /** Only for the product that the page shows: what the quote accepts for a new buyer now, and whether checkout can reserve it. */
  published?: PublishedOffers;
}
export type CurrentOffers = ReadonlyMap<string, CurrentOffer>;

/** One PostgreSQL instant. Price writers use this clock. */
async function databaseTime(db: PgQueryExecutor): Promise<string> {
  const { rows: [now] } = await db.query('SELECT clock_timestamp() AS at');
  if (!(now?.at instanceof Date)) throw new Error('database_time_unavailable');
  return now.at.toISOString();
}

/** Units of a product that checkout can reserve at this instant. A first purchase records a missing stock row from the
 * configured quantity and never writes over a row. The reservation refuses a record past its `staleAfter`. */
export function sellableUnits({ purchase: { stock } }: StoreConfig, sku: string, row: NewPurchaseStockRow | undefined, atTime: string): number {
  if (row && row.source !== 'missing') return row.availableForNewPurchases ?? 0;
  return Date.parse(stock.staleAfter) > Date.parse(atTime) ? stock.quantities[sku] ?? 0 : 0;
}

/** The products of priced lines that a new buyer cannot reserve in full. A failed or slow read reports none: the price does not
 * wait for the stock, and the reservation decides. `connect` gives a session without an open transaction. */
export async function stockShortages(connect: () => Promise<PgQueryExecutor & { release?(): void }>, config: StoreConfig,
  lines: readonly { readonly sku: string; readonly quantity: number }[]): Promise<StockShortage[]> {
  const wanted = new Map<string, number>();
  for (const { sku, quantity } of lines) wanted.set(sku, (wanted.get(sku) ?? 0) + quantity);
  let db: Awaited<ReturnType<typeof connect>> | undefined;
  try {
    db = await connect();
    await db.query("BEGIN READ ONLY; SET LOCAL statement_timeout = '1s'");
    const atTime = await databaseTime(db);
    const rows = await createPostgresStockAvailability(db, { sourceKey: `starter-demo:${config.id}`, now: () => atTime }).readInstalled([...wanted.keys()]);
    return Array.from(wanted, ([sku, units]) => ({ sku, wanted: units, available: Math.max(0, sellableUnits(config, sku, rows.get(sku), atTime)) }))
      .filter(item => item.available < item.wanted);
  } catch { return []; } finally {
    await db?.query('ROLLBACK').catch(() => undefined);
    db?.release?.();
  }
}

/** The sale catalogue at the prices of a new quote, read through the quote's own price reader. */
async function readCurrentPrices(db: PgQueryExecutor, config: StoreConfig, products: readonly StarterCatalogueItem[]) {
  const offers = new Map<string, CurrentOffer>(), { country: regionCode, currency } = config.market;
  const { rows } = await db.query('SELECT id, sku FROM public.catalog_skus WHERE sku=ANY($1::text[])', [products.map(item => item.sku)]);
  const ids = new Map(rows.map(row => [String(row.sku), String(row.id)]));
  if (!products.some(item => ids.has(item.sku))) return { value: { products: [...products] }, offers, atTime: '' };
  const atTime = await databaseTime(db);
  const authority = createCommercePriceAuthorityPort(createPostgresCommercePriceAuthorityReadPort(db));
  const read = (variantId: string, mode: PurchaseMode) => authority.resolvePrice({ variantId, regionCode, currency, channel: 'D2C', mode, atTime })
    .then(price => price.unitPriceMinor, (error: unknown) => {
      // The quote refuses this mode for the same reason.
      if (error instanceof CommercePriceAuthorityError) return undefined;
      throw error;
    });
  const current = await Promise.all(products.map(async product => {
    const id = ids.get(product.sku);
    if (!id) return product;
    offers.set(product.sku, {});
    if (config.purchase.taxBasis === 'tax_exclusive') return product;
    const { permittedPurchaseModes: modes, unitPrice } = product;
    const [once, recurring] = await Promise.all([read(id, 'one_time'), modes.includes('subscription') ? read(id, 'subscription') : undefined]);
    offers.set(product.sku, { unitMinor: { ...(once !== undefined && { one_time: once }), ...(recurring !== undefined && { subscription: recurring }) } });
    return once === undefined ? product : { ...product, unitPrice: { ...unitPrice, amountMinor: once } };
  }));
  return { value: { products: current }, offers, atTime };
}

export function composeCatalogueStorefront(defaultTransactions: Transactions, readPage = readPostgresCatalogStorefrontPage,
  readCatalogue = starterCatalogue) {
  async function resolveCatalogue(config: StoreConfig, transactions = defaultTransactions) {
    try {
      const products = new Map<string, StarterCatalogueItem>(config.offer.products.map(item => [item.sku, item]));
      const seedCount = new Set(editorProducts(config).filter(item => item.permittedPurchaseModes.length).map(item => item.sku)).size;
      const budget = Math.max(0, starterQuoteCatalogMaxItems - seedCount), pages = Math.max(1, Math.ceil(budget / pageSize));
      const receipts = new Map<string, ReturnType<ReturnType<typeof starterCatalogue>['readInstalled']>>();
      let catalogue: ReturnType<typeof starterCatalogue> | undefined;
      try { catalogue = readCatalogue(); } catch { /* Unverified metadata carries no public attributes. */ }
      let cursor: CatalogMembershipCursor | null = null, headDigest: string | undefined, count = 0;
      let variants: Awaited<ReturnType<typeof readRecurringVariants>> | undefined;
      const revisions = new Map<string, CatalogSkuRevisionRef>();
      const visited = new Set<string>();
      for (let page = 1; page <= pages; page++) {
        const result = await readPage(transactions, { offerVersion: checkoutSubscriptionOfferVersion, limit: pageSize,
          regionCode: config.market.country, currency: config.market.currency, channel: 'D2C', cursor });
        if ('outcome' in result) {
          if (page === 1 && result.issue === 'offer_unpublished') break;
          return failure(result.reason, result.message, Object.getOwnPropertyDescriptor(result, 'cause')?.value);
        }
        if (cursor && (result.protocol !== 'governed' || result.headDigest !== headDigest))
          return failure('catalog_publication_head_moved', 'Start a fresh read from the first page.');
        if (result.protocol === 'legacy') break;
        headDigest = result.headDigest;
        count += result.products.reduce((total, product) => total + product.skus.length, 0);
        cursor = result.nextCursor;
        if (cursor && visited.has(cursor.skuId))
          return failure('starter_catalogue_cursor_invalid', 'Verify the installed reader and retry from the first page.');
        if (count > budget || cursor && (count >= budget || page === pages))
          return failure('starter_catalogue_page_limit', pageFix);
        for (const { typeRef } of result.products) {
          const key = `${typeRef.key}@${typeRef.version}`;
          if (receipts.has(key)) continue;
          try { receipts.set(key, catalogue?.readInstalled(typeRef)); }
          catch { receipts.set(key, undefined); }
        }
        const candidates = result.products.flatMap(product => product.skus).filter(sku => sku.sell.subscription && sku.price.subscription);
        const admitted = new Map<string, CatalogSkuRevisionRef>();
        if (candidates.length) {
          variants ??= await transactions.run(db => readRecurringVariants(db, config, result.headDigest));
          for (const { skuId, skuCode, skuRevision, minQuantity } of candidates) {
            if (products.has(skuCode) || !variants.some(item => item.variantId === skuId && item.sku === skuCode && item.minQuantity === minQuantity
              && sameRevision(item.revision, skuRevision))) continue;
            admitted.set(skuCode, skuRevision);
          }
        }
        const mapped = readStarterProducts(projectPublishedCatalogOfferPage(result, [...receipts.values()].filter(row => !!row)),
          config, new Set(admitted.keys()));
        for (const item of mapped.products) {
          if (products.has(item.sku)) continue;
          products.set(item.sku, item);
          if (item.recurring) revisions.set(item.sku, admitted.get(item.sku)!);
        }
        for (const { code, subject } of mapped.exclusions) {
          const [path, cause, fix, recheck] = fixes[code];
          console.warn(JSON.stringify({ code, subject, path, observed: 'The published SKU was omitted from the storefront.',
            cause, fix, recheck }));
        }
        if (!cursor) break;
        visited.add(cursor.skuId);
      }
      const { rows: [census] } = await transactions.run(db => db.query(`SELECT count(*)::int AS count FROM (
        SELECT 1 FROM public.catalog_skus WHERE status='active' AND (sellable_standalone OR sellable_in_subscription) LIMIT $1
      ) active_sellable`, [starterQuoteCatalogMaxItems + 1]));
      if (typeof census?.count !== 'number') throw new Error('starter_catalogue_census_invalid');
      if (census.count > starterQuoteCatalogMaxItems) return failure('starter_catalogue_page_limit', pageFix);
      return { ok: true as const, value: { products: [...products.values()] },
        ...(revisions.size && { recurringRevisions: Object.fromEntries(revisions) }) };
    } catch (cause) { return failure('starter_catalogue_read_unavailable', readFix, cause); }
  }
  // The shell, editors and order continuations still need the complete product identities.
  async function resolveSaleCatalogue(config: StoreConfig) {
    const result = await resolveCatalogue(config);
    if (!result.ok || !config.purchase.deliveryAlignment) return result;
    try {
      if (await defaultTransactions.run(automaticAlignmentAvailable)) return result;
      const products = result.value.products.flatMap(product => {
        if (!product.permittedPurchaseModes.includes('one_time')) return [];
        const single = { ...product, permittedPurchaseModes: ['one_time' as const] };
        delete single.recurring;
        return [single];
      });
      return { ok: true as const, value: { products } };
    } catch (cause) { return failure('starter_catalogue_read_unavailable', readFix, cause); }
  }
  async function resolveCurrentPrices(config: StoreConfig) {
    const result = await resolveSaleCatalogue(config);
    if (!result.ok) return result;
    try { return { ...result, ...await defaultTransactions.run(db => readCurrentPrices(db, config, result.value.products)) }; }
    catch (cause) { return failure('starter_catalogue_read_unavailable', readFix, cause); }
  }
  const offerReads = new Map<string, Promise<PublishedOffers>>();
  async function readOffers(context: OfferContext, product: StarterCatalogueItem, atTime: string, quote: ReadOffer,
    current: CurrentOffer['unitMinor']): Promise<PublishedOffers> {
    const { config } = context, { sku } = product, offers: PublishedOffers = {};
    // The page and its price still stand. Without its facts it makes no offer to search engines.
    const unread = () => { console.warn('starter_dependency_unavailable: storefront.catalogue, offers'); };
    const stock = await defaultTransactions.run(db => createPostgresStockAvailability(db, { sourceKey: `starter-demo:${config.id}`,
      now: () => atTime }).readInstalled([sku])).catch(unread);
    if (!stock) return offers;
    const units = sellableUnits(config, sku, stock.get(sku), atTime);
    for (const mode of product.permittedPurchaseModes) {
      // A refusal can end its transaction, so each mode has its own.
      const offer = await defaultTransactions.run(db => quote(db, context, product, mode, atTime, current?.[mode])).catch(unread);
      if (offer) offers[mode] = { ...offer, inStock: units >= offer.cart.lines[0]!.quantity };
    }
    return offers;
  }
  /** What a buyer page publishes: the sale catalogue at its current prices, and the offers of the product that it shows. Checkout
   * uses the same connections, so visitors who open one product at the same moment share its read. */
  async function resolvePublishedOffers(base: StoreConfig, shown: (products: readonly StarterCatalogueItem[]) => StarterCatalogueItem | undefined, quote: ReadOffer) {
    const result = await resolveCurrentPrices(base);
    if (!result.ok) return result;
    const { value, value: { products }, recurringRevisions, atTime } = result, offers = new Map(result.offers), product = shown(products);
    if (product && offers.has(product.sku)) {
      const { sku } = product, owned = [...base.offer.products, ...base.subscriptionEditing.catalogue].some(item => item.sku === sku);
      // The buyer's own quote reads a product of the published catalogue with the same facts.
      const context = owned ? { config: base } : { config: bindCatalogueOffers(base, products), quoteProducts: products, recurringRevisions };
      const key = JSON.stringify([base.id, sku]);
      const read = offerReads.get(key) ?? readOffers(context, product, atTime, quote, offers.get(sku)!.unitMinor).finally(() => offerReads.delete(key));
      offerReads.set(key, read);
      offers.set(sku, { ...offers.get(sku), published: await read });
    }
    return { ok: true as const, value, offers: offers as CurrentOffers };
  }
  const action: ActionBinding = async (input, context) => {
    if (!accountSchemas.storefrontCatalogueInput.safeParse(input).success) return { ok: false, code: 'starter_input_invalid' };
    const result = await resolveCurrentPrices(context.config);
    return result.ok ? { ok: true, value: result.value } : result;
  };
  return { resolveCatalogue, resolveSaleCatalogue, resolvePublishedOffers, action };
}
