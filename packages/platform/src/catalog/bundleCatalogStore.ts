import { createEffectiveBundleCatalogStore } from "./effectiveBundleCatalogStore.js";
import type {
  ActiveBundleComposition,
  BundleCatalogReadPort,
  BundleDetail,
  BundleHistoryInput,
  BundleHistoryResult,
  GetBundleInput,
  ListBundlesInput,
  ListBundlesResult,
} from "./bundleCatalogReadPort.js";
import type { PgQueryExecutor } from "../data/index.js";
import {
  createBundleRowReader,
  groupBundleComponents,
  toBundleComponent,
  toBundleConstraint,
  toBundlePrice,
  toBundleSummary,
  type BundleRow,
  type ComponentRow,
  type PriceRow,
} from "./_bundleStoreShared.js";
import {
  LIST_SQL,
  COUNT_SQL,
  DETAIL_SQL,
  COMPONENT_SQL,
  FEED_COMPONENT_SQL,
  PRICE_SQL,
  OWN_LIST_SQL,
  CURRENCY_LIST_SQL,
  FEED_SQL,
  HISTORY_SQL,
  HISTORY_COUNT_SQL,
} from "./bundleCatalogQueries.js";


/**
 * Direct-Postgres adapter for the bundle read port. A real adapter: it renders the
 * joins itself, against the same three relations both chains declare, and reads no
 * row the port's contract does not name.
 *
 * It goes through no transaction lane and switches no role. A read needs no
 * principal, and the public platform manifest declares no managed role to switch
 * into; the port contract has no write operation, so read-only is a property of
 * the shape rather than a promise in a comment.
 *
 * The one place the two chains genuinely differ is the operator trail: this chain
 * reads the neutral `catalog_bundle_write_events` ledger the platform forward
 * created, because it has no audit table and no operator registry to name.
 */

interface ActiveBundleRow {
  id: string;
  code: string;
  title: string;
  fulfillment_mode: string;
  mode: string;
  target_price_minor: number;
  price_list_id: string;
  currency: string;
}

interface WriteEventRow {
  id: string;
  bundle_code: string;
  action: string;
  before_state: unknown;
  after_state: unknown;
  created_at: string;
}

export function createPostgresBundleCatalogStore(
  executor: PgQueryExecutor,
  options?: { priceAuthority?: "effective" },
): BundleCatalogReadPort {
  if (options?.priceAuthority === "effective") {
    return createEffectiveBundleCatalogStore(executor, createPostgresBundleCatalogStore(executor));
  }
  const rows = createBundleRowReader(executor);

  async function components(bundleId: string, priceListId: string | null) {
    return (await rows<ComponentRow>(COMPONENT_SQL, [bundleId, priceListId])).map(toBundleComponent);
  }

  async function selectPriceList(
    bundleId: string,
    input: GetBundleInput,
  ): Promise<{ id: string; currency: string } | null> {
    const list = input.currency
      ? await rows<{ id: string; currency: string }>(CURRENCY_LIST_SQL, [input.currency])
      : await rows<{ id: string; currency: string }>(OWN_LIST_SQL, [bundleId, input.mode ?? null]);
    return list[0] ?? null;
  }

  return {
    async listBundles(input: ListBundlesInput): Promise<ListBundlesResult> {
      const escapedQuery = input.query === undefined || input.query === null ? null : input.query.replace(/[\\%_]/g, "\\$&");
      const filter = [input.status, escapedQuery];
      const [page, counted] = await Promise.all([
        rows<BundleRow>(LIST_SQL, [...filter, input.limit, input.offset]),
        rows<{ total: string | number }>(COUNT_SQL, filter),
      ]);
      return { bundles: page.map(toBundleSummary), total: Number(counted[0]?.total ?? page.length) };
    },

    async getBundle(input: GetBundleInput): Promise<BundleDetail | null> {
      const bundle = (await rows<BundleRow>(DETAIL_SQL, [input.code]))[0];
      if (!bundle) return null;
      const list = await selectPriceList(bundle.id, input);
      const [componentRows, priceRows] = await Promise.all([
        components(bundle.id, list?.id ?? null),
        rows<PriceRow>(PRICE_SQL, [bundle.id]),
      ]);
      return {
        ...toBundleSummary(bundle),
        compositionConstraint: toBundleConstraint(bundle.composition_constraint),
        metadata: bundle.metadata ?? {},
        components: componentRows,
        prices: priceRows.map(toBundlePrice),
        resolvedCurrency: list?.currency ?? null,
        resolvedPriceListId: list?.id ?? null,
      };
    },

    async listActiveBundleCompositions(
      input: { currency?: string } = {},
    ): Promise<ActiveBundleComposition[]> {
      // A bundle may carry several active prices (a scheduled successor); the feed
      // takes the newest window per bundle, which is what the ORDER BY already put first.
      const selected = new Map<string, ActiveBundleRow>();
      for (const row of await rows<ActiveBundleRow>(FEED_SQL, [input.currency ?? null])) {
        if (!selected.has(row.id)) selected.set(row.id, row);
      }
      if (selected.size === 0) return [];

      const chosen = [...selected.values()];
      const byBundle = groupBundleComponents(
        await rows<ComponentRow>(FEED_COMPONENT_SQL, [
          chosen.map((row) => row.id),
          chosen.map((row) => row.price_list_id),
        ]),
        toBundleComponent,
      );
      return chosen.map((row) => ({
        code: row.code,
        title: row.title,
        fulfillmentMode: row.fulfillment_mode,
        currency: row.currency,
        targetPriceMinor: row.target_price_minor,
        mode: row.mode,
        components: byBundle.get(row.id) ?? [],
      }));
    },

    async listBundleHistory(input: BundleHistoryInput): Promise<BundleHistoryResult> {
      const [page, counted] = await Promise.all([
        rows<WriteEventRow>(HISTORY_SQL, [input.code, input.limit, input.offset]),
        rows<{ total: string | number }>(HISTORY_COUNT_SQL, [input.code]),
      ]);
      return {
        // This chain has no operator registry, so it can record WHICH principal
        // wrote but never what kind of actor it was; both fields stay null rather
        // than being invented from the principal id.
        events: page.map((row) => ({
          id: row.id,
          action: row.action,
          actorKind: null,
          actorEmail: null,
          entityId: row.bundle_code,
          oldValue: row.before_state ?? null,
          newValue: row.after_state ?? null,
          occurredAt: row.created_at,
        })),
        total: Number(counted[0]?.total ?? page.length),
      };
    },
  };
}
