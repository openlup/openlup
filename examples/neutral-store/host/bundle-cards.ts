import { listCheckoutBundles, type CheckoutBundleExpansion, type CheckoutBundleOffer } from '@openlup/platform/catalog';
import type { PgQueryExecutor } from '@openlup/platform/data';
import { boxComponents, boxTargets, sharedTarget, type BoxTarget } from './box-preview.ts';
import type { BundleCard, StoreConfig } from '../shared/config.ts';

// Each projection belongs to one request. Only its server-side object can carry
// admission evidence through dispatch. JSON and the shared card schema stay unchanged.
const admitted = new WeakMap<BundleCard, Pick<CheckoutBundleOffer, 'bundleId' | 'priceId' | 'revision' | 'targetPriceMinor'>>();

export function matchesAdmittedBox(card: BundleCard, line: { lineKey: string; quantity: number },
  expansion: CheckoutBundleExpansion<'gross' | 'net'>) {
  const expected = admitted.get(card);
  if (!expected) return true; // Static cards have no version family.
  const totals = Array<number>(line.quantity).fill(0);
  for (const part of expansion.bundleAllocations) {
    if (part.bundleLineKey !== line.lineKey) continue;
    if (part.bundleCode !== card.code || part.bundleId !== expected.bundleId || part.priceId !== expected.priceId
      || part.revision !== expected.revision || part.bundleIndex < 1 || part.bundleIndex > line.quantity) return false;
    const price = expansion.bundlePricing.find(row => row.lineKey === part.lineKey);
    if (!price || !('unitGrossMinor' in price)) return false;
    totals[part.bundleIndex - 1]! += price.quantity * price.unitGrossMinor;
  }
  return totals.every(total => total === expected.targetPriceMinor);
}

/** One PostgreSQL instant for a whole quote. Price writers and purchase admission use this clock.
 * Microseconds keep a price that started within the same millisecond. */
export async function databaseTime(db: PgQueryExecutor): Promise<string> {
  const { rows: [instant] } = await db.query(
    `SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS as_of`);
  if (typeof instant?.as_of !== 'string') throw new Error('database_time_unavailable');
  return instant.as_of;
}

/** Select the version independently of eligibility. Losing a price must never expose an older box. */
export async function resolveBundleCards(db: PgQueryExecutor, config: StoreConfig, explicitTime?: string,
  subscriptionOffers?: CheckoutBundleOffer[], reviewedTarget?: BoxTarget,
  saleProducts?: StoreConfig['offer']['products']): Promise<StoreConfig> {
  const { offer, market } = config;
  const cards = offer.bundleOffers ?? [];
  const codes = cards.flatMap(card => card.nativeVersions ?? []);
  if (!codes.length) return config;
  const project = (bundleOffers: readonly BundleCard[]) => ({ ...config, offer: { ...offer, bundleOffers } });
  try {
    const atTime = explicitTime ?? await databaseTime(db);
    const { rows } = await db.query(`SELECT code, id, (extract(epoch from updated_at)*1000000)::bigint::text AS revision
      FROM public.catalog_bundles WHERE status='active' AND code=ANY($1::text[])`, [codes]);
    const modes = new Set(cards.flatMap(card => card.nativeVersions ? card.permittedPurchaseModes : []));
    const offers = subscriptionOffers ?? (await Promise.all([...modes].map(mode =>
      listCheckoutBundles(db, { mode, currency: market.currency, regionCode: market.country, atTime }).catch(() => [])))).flat();
    const options = offers.filter(item => codes.includes(item.code)).flatMap(item => item.components);
    if (!options.length) return project(cards.filter(card => !card.nativeVersions));
    const { components, list } = await boxComponents(db, config, options, atTime, false);
    const targets = await boxTargets(db, rows.map(row => row.id), list, atTime);
    const prices = new Map(components.map(item => [item.sku, item]));
    // Published products can narrow a native family but cannot extend its configured scope.
    const lists = saleProducts ? [offer.products, saleProducts] : [offer.products];
    return project(cards.flatMap((card): BundleCard[] => {
      const versions = card.nativeVersions;
      if (!versions) return [card];
      const active = rows.filter(row => typeof row.code === 'string' && versions.includes(row.code));
      if (active.length !== 1) return [];
      const live = active[0]!;
      const target = sharedTarget(targets, live.id, card);
      if (!target || (reviewedTarget && (target.id !== reviewedTarget.id
        || target.target_price_minor !== reviewedTarget.target_price_minor))) return [];
      const candidates = offers.filter(item => item.code === live.code && item.bundleId === live.id
        && item.priceId === target.id && item.targetPriceMinor === target.target_price_minor
        && item.revision === live.revision && item.choice?.pricing === 'fixed' && card.permittedPurchaseModes.includes(item.mode)
        && item.components.every(part => {
          const price = prices.get(part.sku);
          return part.unitPriceMinor === (item.mode === 'one_time' ? price?.oneTimeMinor : price?.subscriptionMinor)
            && lists.every(products => products.some(product =>
              product.sku === part.sku && product.permittedPurchaseModes.includes(item.mode)));
        }));
      const current = candidates[0];
      if (!current?.choice || current.choice.groups.reduce((sum, group) => sum + group.quantity, 0) > offer.maxUnits) return [];
      const { groups, pricing } = current.choice;
      const projected: BundleCard = { code: current.code, title: card.title,
        permittedPurchaseModes: card.permittedPurchaseModes.filter(mode => candidates.some(item => item.mode === mode)),
        contents: { groups, pricing, limits: Object.fromEntries(current.components.map(part => [part.sku, part.quantity])) } };
      const { bundleId, priceId, revision, targetPriceMinor } = current;
      admitted.set(projected, { bundleId, priceId, revision, targetPriceMinor });
      return [projected];
    }));
  } catch {
    // An unavailable family cannot supply fallback contents. Independent static cards still work.
    return project(cards.filter(card => !card.nativeVersions));
  }
}
