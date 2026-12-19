import type { PgQueryExecutor } from "../data/index.js";
import { assertPrimaryUnitGtinAuthority, type CatalogSkuIdentifier } from "./contracts/foundation.js";
import { BundleCatalogReadError, type BundleCatalogReadPort, type BundleComponentRow, type GetBundleInput } from "./bundleCatalogReadPort.js";
import { uniqueBundlePrice, selectEffectiveBundleTargetPrice } from "./bundlePriceSelection.js";
import { COUNT_SQL } from "./bundleCatalogQueries.js";
import { LIST_SQL, DETAIL_SQL, COMPONENT_SQL, FEED_COMPONENT_SQL, PRICE_SQL, OWN_LIST_SQL, CURRENCY_LIST_SQL, FEED_SQL, CHECKOUT_FEED_SQL, NET_CHECKOUT_FEED_SQL, NET_FEED_COMPONENT_SQL } from "./effectiveBundleCatalogQueries.js";
import {
  createBundleRowReader,
  groupBundleComponents,
  toBundleComponent,
  toBundleConstraint,
  toBundlePrice,
  toBundleSummary,
  type BundleRow,
  type ComponentRow as BaseComponentRow,
  type PriceRow as BasePriceRow,
} from "./_bundleStoreShared.js";

interface ComponentRow extends BaseComponentRow {
  reference_price_count: number | string;
  base_price_entry_id?: string;
  document_revision_id?: string;
  document_digest?: string;
  sku_status: string;
  product_status: string;
  net_weight_g: number;
  sellable_standalone: boolean;
  sellable_in_subscription: boolean;
  document_ready: boolean;
  identifiers: CatalogSkuIdentifier[];
}

interface PriceRow extends BasePriceRow {
  price_list_id: string;
}

interface ActiveBundleRow {
  price_id?: string;
  revision?: string;
  composition_constraint: Record<string, unknown>;
  id: string;
  code: string;
  title: string;
  fulfillment_mode: string;
  mode: string;
  target_price_minor: number;
  price_list_id: string;
  currency: string;
  region_code: string;
}


/** Selected only by the explicit effective-authority option. */
export function createEffectiveBundleCatalogStore(executor: PgQueryExecutor, incumbent: BundleCatalogReadPort): BundleCatalogReadPort {
  const rows = createBundleRowReader(executor);
  async function selectPriceList(bundleId: string, input: GetBundleInput): Promise<{ id: string; currency: string } | null> {
    const atTime = input.atTime ?? new Date().toISOString(), mode = input.mode ?? "one_time";
    const own = input.currency ? [] : await rows<{ id: string; currency: string; region_code: string; mode: string }>(OWN_LIST_SQL, [bundleId, mode, atTime]);
    const chosenPrice = uniqueBundlePrice(own, mode), chosen = chosenPrice ? [chosenPrice] : [];
    const currency = input.currency ?? chosen[0]?.currency;
    if (!currency) return null;
    const candidates = await rows<{ id: string; currency: string }>(CURRENCY_LIST_SQL, [currency, input.regionCode ?? chosen[0]?.region_code ?? null, atTime]);
    if (candidates.length > 1) throw new BundleCatalogReadError("bundle_price_list_ambiguous");
    if (chosen[0] && candidates[0] && chosen[0].id !== candidates[0].id) throw new BundleCatalogReadError("bundle_price_list_changed");
    return candidates[0] ?? null;
  }
  return {
    ...incumbent,
    async listBundles(input) {
      const escapedQuery = input.query === undefined || input.query === null ? null : input.query.replace(/[\\%_]/g, "\\$&");
      const filter = [input.status, escapedQuery];
      const [page, counted] = await Promise.all([
        rows<BundleRow>(LIST_SQL, [...filter, input.limit, input.offset]),
        rows<{ total: string | number }>(COUNT_SQL, filter),
      ]);
      return { bundles: page.map(toBundleSummary), total: Number(counted[0]?.total ?? page.length) };
    },
    async getBundle(input) {
      const bundle = (await rows<BundleRow>(DETAIL_SQL, [input.code]))[0];
      if (!bundle) return null;
      const atTime = input.atTime ?? new Date().toISOString();
      const list = await selectPriceList(bundle.id, { ...input, atTime });
      const [componentRows, priceRows] = await Promise.all([
        rows<ComponentRow>(COMPONENT_SQL, [bundle.id, list?.id ?? null, atTime, input.mode ?? "one_time"]).then(rows => rows.map(toComponent)),
        rows<PriceRow>(PRICE_SQL, [bundle.id]),
      ]);
      return {
        ...toBundleSummary(bundle), compositionConstraint: toBundleConstraint(bundle.composition_constraint), metadata: bundle.metadata ?? {},
        components: componentRows, prices: priceRows.map(toBundlePrice),
        resolvedTargetPrice: selectEffectiveBundleTargetPrice(priceRows.map(row => ({ price: toBundlePrice(row), priceListId: row.price_list_id })),
          { priceListId: list?.id ?? null, currency: list?.currency ?? null, mode: input.mode ?? "one_time", atTime }),
        resolvedCurrency: list?.currency ?? null, resolvedPriceListId: list?.id ?? null,
      };
    },
    async listActiveBundleCompositions(input = {}) {
      const active = await readEffectiveBundles(executor, input);
      // The fixed feed cannot represent alternatives or price a chosen subset.
      return active.filter(({ row }) => row.composition_constraint?.kind !== "choice")
        .map(({ row, components }) => ({ code: row.code, title: row.title, fulfillmentMode: row.fulfillment_mode,
        currency: row.currency, targetPriceMinor: row.target_price_minor, mode: row.mode, components }));
    },
  };
}

function toComponent(row: ComponentRow): BundleComponentRow {
  if (Number(row.reference_price_count) > 1) throw new BundleCatalogReadError("bundle_price_ambiguous");
  return toBundleComponent(row);
}

function componentReady(row: ComponentRow, mode: string): boolean {
  try { assertPrimaryUnitGtinAuthority(row.identifiers); } catch { return false; }
  return row.sku_status === "active" && row.product_status === "active" && row.document_ready === true
    && Number.isSafeInteger(row.net_weight_g) && row.net_weight_g > 0
    && (mode === "subscription" ? row.sellable_in_subscription : row.sellable_standalone)
    && row.reference_unit_price_minor !== null && Number.isSafeInteger(Number(row.reference_unit_price_minor))
    && Number(row.reference_unit_price_minor) > 0;
}

export async function readEffectiveBundles(executor: PgQueryExecutor,
  input: NonNullable<Parameters<BundleCatalogReadPort["listActiveBundleCompositions"]>[0]>, purpose: "feed" | "checkout" | "net-checkout" = "feed") {
  const rows = createBundleRowReader(executor);
  const atTime = input.atTime ?? new Date().toISOString(), mode = input.mode ?? "one_time";
  const net = purpose === "net-checkout";
  const feedSql = net ? NET_CHECKOUT_FEED_SQL : purpose === "checkout" ? CHECKOUT_FEED_SQL : FEED_SQL;
  const feed = await rows<ActiveBundleRow>(feedSql, [input.currency ?? null, input.regionCode ?? null, atTime, mode]);
  const feedByBundle = new Map<string, ActiveBundleRow[]>();
  for (const row of feed) {
    const group = feedByBundle.get(row.id);
    if (group) group.push(row);
    else feedByBundle.set(row.id, [row]);
  }
  const selected = new Map<string, ActiveBundleRow>();
  const listReads = new Map<string, Promise<{ id: string }[]>>();
  for (const [id, same] of feedByBundle) {
    const candidate = uniqueBundlePrice(same, mode)!;
    for (const row of same) {
      const key = `${row.currency}:${row.region_code}`;
      if (!listReads.has(key)) listReads.set(key, rows<{ id: string }>(CURRENCY_LIST_SQL, [row.currency, row.region_code ?? null, atTime]));
      const lists = await listReads.get(key)!;
      if (lists.length > 1) throw new BundleCatalogReadError("bundle_price_list_ambiguous");
      if (lists[0]?.id !== row.price_list_id) throw new BundleCatalogReadError("bundle_price_list_changed");
    }
    selected.set(id, candidate);
  }
  if (!selected.size) return [];
  const chosen = [...selected.values()];
  const args = [chosen.map(row => row.id), chosen.map(row => row.price_list_id), atTime];
  const source = await rows<ComponentRow>(net ? NET_FEED_COMPONENT_SQL : FEED_COMPONENT_SQL, net ? args : [...args, mode]);
  const byBundle = groupBundleComponents(source, component => {
    const anchor = net && component.base_price_entry_id && component.document_revision_id && component.document_digest
      ? { basePriceEntryId: component.base_price_entry_id, documentRevisionId: component.document_revision_id,
        documentDigest: component.document_digest, skuId: component.variant_id, priceListId: selected.get(component.bundle_id)!.price_list_id }
      : undefined;
    const part = toComponent(component);
    return { ready: componentReady(component, mode) && (!net || !!anchor), part: { ...part, ...(anchor && { anchor }) } };
  });
  return chosen.flatMap(row => {
    const parts = byBundle.get(row.id);
    if (!parts?.length || parts.some(part => !part.ready)) return [];
    return [{ row, components: parts.map(item => item.part) }];
  });
}
