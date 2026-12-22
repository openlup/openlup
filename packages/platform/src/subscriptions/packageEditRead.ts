import { createHash } from "node:crypto";
import { nativeRenewalShipping, nativeRetainedTerms } from "./nativeRenewalTerms.js";
import type { PackageEditMoney, PackageEditReadPort, PackageEditPricedLine } from "./packageEditContracts.js";
import { subscriptionRecord, type SubscriptionQueryExecutor } from "./postgresRenewalStore.js";

/** The same settings key, column and strict integer domain are used by the definer apply. */
export function createPostgresPackageEditReadPort(db: SubscriptionQueryExecutor): PackageEditReadPort {
  return {
    async readSubscription(id) {
      const row = (await db.query("SELECT cadence_days,composition_constraint,template_version FROM public.subscriptions WHERE id=$1::uuid", [id])).rows[0];
      if (!row) throw new Error("subscription_reprice_subscription_not_found");
      const version = Number(row.template_version);
      if (!Number.isInteger(version) || version < 1) throw new Error("subscription_reprice_invalid_template_version");
      const cadenceDays = Number(row.cadence_days);
      if (!Number.isInteger(cadenceDays) || cadenceDays < 1 || cadenceDays > 2_147_483_647) throw new Error("subscription_reprice_invalid_plan_length");
      return { cadenceDays, templateVersion: version,
        compositionConstraint: row.composition_constraint == null ? null : subscriptionRecord(row.composition_constraint) };
    },
    async readLines(id) {
      const rows = (await db.query(`SELECT l.*,t.quantity*t.unit_amount_minor AS frozen_gross,t.quantity AS frozen_quantity,
        s.currency_code AS frozen_currency FROM public.subscription_lines l JOIN public.catalog_skus sku ON sku.id=l.variant_id
        LEFT JOIN LATERAL (SELECT t.* FROM public.subscription_renewal_term_lines t WHERE t.subscription_id=l.subscription_id AND t.sku=sku.sku
          AND t.quantity=l.quantity AND t.unit_amount_minor=l.unit_price_minor ORDER BY t.line_ordinal LIMIT 1) t ON true
        LEFT JOIN public.subscription_renewal_terms s ON s.subscription_id=l.subscription_id
        WHERE l.subscription_id=$1::uuid ORDER BY l.sort_order,l.variant_id`, [id])).rows;
      return rows.map(row => ({ lineId: String(row.id), variantId: String(row.variant_id), quantity: Number(row.quantity),
        sortOrder: Number(row.sort_order), isAddon: row.is_addon === true,
        ...(row.frozen_gross != null && Number.isSafeInteger(Number(row.frozen_gross)) && typeof row.frozen_currency === "string"
          ? { frozenLineSubtotalGross: { amountMinor: Number(row.frozen_gross), currency: row.frozen_currency } } : {}) }));
    },
    async readMinimumBaseUnits() {
      const raw = (await db.query("SELECT value_text FROM public.commerce_settings WHERE key='subscription_minimum_base_units'")).rows[0]?.value_text;
      if (typeof raw !== "string" || !/^[1-9][0-9]*$/u.test(raw) || !Number.isSafeInteger(Number(raw)) || Number(raw) > 2_147_483_647) {
        throw new Error("subscription_reprice_minimum_base_units_unavailable");
      }
      return Number(raw);
    },
  };
}

export function editDeadline(row: Record<string, unknown>) {
  const next = row.next_cycle_at;
  if (next == null) return null;
  const time = next instanceof Date ? next.getTime() : Date.parse(String(next));
  return new Date(time - Number(row.edit_window_hours) * 3_600_000).toISOString();
}

// Recheck after pricing. Completed receipts bypass this guard.
export function assertEditDeadline(row: Record<string, unknown>, now: string) {
  const cutoff = editDeadline(row);
  if (cutoff && Date.parse(cutoff) <= Date.parse(now)) throw new Error("subscription_edit_window_closed");
}

/** Rescheduling can change the reviewed cycle without changing the package version or prices. */
export function bindEditCycle<T extends { quoteHash: string }>(quote: T, row: Record<string, unknown>): T {
  const quoteHash = createHash("sha256").update(JSON.stringify([quote.quoteHash, row.next_cycle_at, row.edit_window_hours])).digest("hex");
  return { ...quote, quoteHash };
}

export const activePurchaseGroup: string = "(public.subscription_renewal_purchase_terms(s.id)->'purchaseGroup') IS NOT NULL AS grouped";

export interface GroupEditPricing {
  current: PackageEditMoney;
  currentShippingMinor: number;
  total(product: PackageEditMoney): PackageEditMoney;
}

/** Read only for a fresh group edit. A retired SKU is still part of the current agreement. */
export async function readGroupEditPricing(db: SubscriptionQueryExecutor, id: string, owned: Record<string, unknown>): Promise<GroupEditPricing | undefined> {
  if (!owned.grouped) return undefined;
  const row = (await db.query(`SELECT t.currency_code, public.subscription_renewal_purchase_terms(t.subscription_id) AS purchase_facts,
    (SELECT sum(l.quantity::bigint*l.unit_amount_minor) FROM public.subscription_renewal_term_lines l
      WHERE l.subscription_id=t.subscription_id) AS product_minor
    FROM public.subscription_renewal_terms t WHERE t.subscription_id=$1::uuid AND t.bundle_template IS NULL`, [id])).rows[0];
  if (!row || row.product_minor == null || typeof row.currency_code !== "string") throw new Error("subscription_reprice_current_package_unpriceable");
  const currency = row.currency_code, terms = nativeRetainedTerms(row), facts = subscriptionRecord(row.purchase_facts);
  function total(product: PackageEditMoney) {
    if (product.currency !== currency) throw new Error("subscription_shipping_currency_mismatch");
    if (!Number.isSafeInteger(product.amountMinor) || product.amountMinor < 0) throw new Error("subscription_reprice_current_package_unpriceable");
    const shipping = nativeRenewalShipping(product.amountMinor, currency, terms?.shippingTerms, facts.shippingAmountMinor);
    return { ...product, amountMinor: product.amountMinor + shipping };
  }
  const productMinor = Number(row.product_minor), current = total({ amountMinor: productMinor, currency });
  return { current, currentShippingMinor: current.amountMinor - productMinor, total };
}

/** The group quote contains products and retained shipping only. No second price lookup. */
export function previewShipping(group: GroupEditPricing | undefined, proposed: PackageEditMoney, lines: PackageEditPricedLine[]) {
  if (!group) return {};
  const product = lines.reduce((sum, line) => sum + line.quoteLine.lineSubtotalGross.amountMinor, 0);
  return { shipping: { currentMinor: group.currentShippingMinor, proposedMinor: proposed.amountMinor - product } };
}
