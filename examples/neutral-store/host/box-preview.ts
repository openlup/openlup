import { assertPrimaryUnitGtinAuthority, type CatalogSkuIdentifier } from '@openlup/platform/catalog/contracts';
import { createPostgresStockAvailability } from '@openlup/platform/inventory';
import { asPostgresSqlExecutor, type PgQueryExecutor } from '@openlup/platform/data';
import type { BundleCard, StoreConfig } from '../shared/config.ts';

type Option = { sku: string; quantity: number };
type Entry = { id: string; mode: string; amount: number; kind: string };
type Candidate = {
  sku: string; ready: boolean; once: boolean; recurring: boolean;
  identifiers: CatalogSkuIdentifier[]; entries: Entry[];
};

export function componentPrice(entries: Entry[], mode: 'one_time' | 'subscription') {
  const exact = entries.filter(row => row.mode === mode);
  // Strict D1 admits an 'any' target, but only exact physical price entries.
  return exact.length === 1 && exact[0]!.kind === 'gross' && exact[0]!.amount > 0 ? exact[0]!.amount : null;
}

export type BoxTarget = { id: string; bundle_id: string; mode: 'any' | 'one_time' | 'subscription'; target_price_minor: number };

// Unlike the native detail view, keep the target ID and all effective overrides.
// Checkout prefers an exact mode even if it has the same amount as the shared row.
export async function boxTargets(db: PgQueryExecutor, ids: unknown[], list: unknown, atTime: string) {
  const { rows } = await asPostgresSqlExecutor(db).query<BoxTarget>(`
    SELECT id, bundle_id, mode, target_price_minor FROM public.catalog_bundle_prices
    WHERE bundle_id=ANY($1::uuid[]) AND price_list_id=$2 AND active AND amount_kind='gross'
      AND target_price_minor > 0 AND valid_from <= $3 AND (valid_to IS NULL OR valid_to > $3)
    ORDER BY id`, [ids, list, atTime]);
  return rows;
}

export function sharedTarget(rows: BoxTarget[], id: unknown, card: BundleCard) {
  const applicable = rows.filter(row => row.bundle_id === id
    && (row.mode === 'any' || card.permittedPurchaseModes.includes(row.mode)));
  return applicable.length === 1 && applicable[0]?.mode === 'any' ? applicable[0] : undefined;
}

// A proposed SKU may not belong to any persisted bundle yet. Count all exact
// entries before requiring gross, as the strict checkout authority does.
export async function boxComponents(db: PgQueryExecutor, config: StoreConfig, options: Option[], atTime: string, readStock = true) {
  const skus = options.map(item => item.sku);
  const { rows: lists } = await db.query(`SELECT id, region_code, amount_basis, created_at::text AS created,
    EXISTS (SELECT 1 FROM public.subscription_price_policy_revisions r WHERE r.price_list_id=l.id
      AND r.region_code=l.region_code AND r.currency=l.currency AND r.channel='D2C') AS derived,
    valid_from <= $2 AND (valid_to IS NULL OR valid_to > $2) AS effective
    FROM public.price_lists l WHERE currency=$1 AND status='active' ORDER BY created_at DESC`,
  [config.market.currency, atTime]);
  const matching = lists.filter(row => row.region_code === config.market.country && row.effective);
  // admin_set_bundle_target_price writes the newest active list in this currency.
  const uniqueNewest = !lists[1] || lists[0]?.created !== lists[1].created;
  const list = uniqueNewest && matching.length === 1 && matching[0] === lists[0] && matching[0]?.amount_basis === 'tax_inclusive'
    ? matching[0].id : null;
  const { rows } = await asPostgresSqlExecutor(db).query<Candidate>(`
    SELECT s.sku, s.sellable_standalone AS once, s.sellable_in_subscription AS recurring,
      (s.status='active' AND p.status='active' AND s.net_weight_g > 0 AND p.primary_sku_id IS NOT NULL
       AND EXISTS (SELECT 1 FROM public.catalog_product_document_revisions d
         WHERE d.id=p.current_document_revision_id AND d.product_id=p.id)) AS ready,
      ARRAY(SELECT jsonb_build_object('issuer', i.issuer, 'normalizedValue', i.normalized_value,
        'kind', i.identifier_kind, 'packKind', i.pack_kind, 'packQuantity', i.quantity, 'isPrimary', i.is_primary)
        FROM public.catalog_sku_identifiers i WHERE i.catalog_sku_id=s.id ORDER BY i.normalized_value) AS identifiers,
      ARRAY(SELECT jsonb_build_object('mode', e.mode, 'amount', e.unit_price_minor, 'kind', e.amount_kind, 'id', e.id)
        FROM public.price_entries e WHERE e.variant_id=s.id AND e.price_list_id=$2
          AND e.active AND e.min_qty=1
          AND e.valid_from <= $3 AND (e.valid_to IS NULL OR e.valid_to > $3) ORDER BY e.id) AS entries
    FROM public.catalog_skus s JOIN public.catalog_products p ON p.id=s.product_id
    WHERE s.sku=ANY($1::text[]) ORDER BY s.sku`, [skus, list, atTime]);
  const inventory = createPostgresStockAvailability(db, { sourceKey: `starter-demo:${config.id}`, now: () => atTime });
  const available = readStock ? await inventory.readInstalled(skus) : undefined;
  const components = options.map(({ sku, quantity }) => {
    const row = rows.find(candidate => candidate.sku === sku);
    const stock = available?.get(sku);
    let ready = row?.ready;
    try { assertPrimaryUnitGtinAuthority(row?.identifiers ?? []); } catch { ready = false; }
    const base = ready && row?.once ? componentPrice(row.entries, 'one_time') : null;
    const recurring = ready && row?.recurring && !matching[0]?.derived ? componentPrice(row.entries, 'subscription') : null;
    return { sku, quantity, stock: !stock || stock.stale ? null : stock.availableForNewPurchases,
      oneTimeMinor: base, subscriptionMinor: base && recurring && recurring <= base ? recurring : null };
  });
  return { components, list, rows };
}
