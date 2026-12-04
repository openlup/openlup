import type { PgQueryExecutor } from "../data/index.js";
import {
  BundleCatalogReadError,
  type BundleComponentRow,
  type BundleSummary,
  type BundleTargetPriceRow,
} from "./bundleCatalogReadPort.js";

export interface BundleRow {
  id: string;
  code: string;
  title: string;
  status: string;
  fulfillment_mode: string;
  updated_at: string;
  component_count: string | number;
  has_active_target_price: boolean;
  composition_constraint: Record<string, unknown> | null;
  metadata: Record<string, unknown> | null;
}

export interface ComponentRow {
  bundle_id: string;
  sku: string;
  title: string | null;
  product_slug: string;
  variant_id: string;
  quantity: number;
  is_addon: boolean;
  sort_order: number;
  reference_unit_price_minor: number | null;
}

export interface PriceRow {
  mode: string;
  target_price_minor: number;
  currency: string;
  amount_kind: string;
  active: boolean;
  valid_from: string;
  valid_to: string | null;
}

/** Wrap driver query failures into the port's own BundleCatalogReadError. */
export function createBundleRowReader(executor: PgQueryExecutor) {
  return async function rows<T>(sql: string, values: unknown[]): Promise<T[]> {
    // A driver failure becomes the port's own read error, so a caller sees the
    // same distinction between "found nothing" and "could not ask" on both chains.
    const result = await executor.query(sql, values).catch((error: unknown) => {
      throw new BundleCatalogReadError(error instanceof Error ? error.message : String(error));
    });
    return (result.rows ?? []) as unknown as T[];
  };
}

export function groupBundleComponents<TRow extends { bundle_id: string }>(
  rows: readonly TRow[],
  mapRow: (row: TRow) => BundleComponentRow,
): Map<string, BundleComponentRow[]> {
  const grouped = new Map<string, BundleComponentRow[]>();
  for (const row of rows) {
    const bucket = grouped.get(row.bundle_id) ?? [];
    bucket.push(mapRow(row));
    grouped.set(row.bundle_id, bucket);
  }
  return grouped;
}

export function toBundleComponent(row: ComponentRow): BundleComponentRow {
  return {
    sku: row.sku,
    title: row.title ?? null,
    productSlug: row.product_slug,
    variantId: row.variant_id,
    quantity: Number(row.quantity),
    isAddon: row.is_addon === true,
    sortOrder: Number(row.sort_order),
    referenceUnitPriceMinor:
      row.reference_unit_price_minor === null || row.reference_unit_price_minor === undefined
        ? null
        : Number(row.reference_unit_price_minor),
  };
}

export function toBundleSummary(row: BundleRow): BundleSummary {
  return {
    code: row.code,
    title: row.title,
    status: row.status,
    fulfillmentMode: row.fulfillment_mode,
    componentCount: Number(row.component_count ?? 0),
    hasActiveTargetPrice: row.has_active_target_price === true,
    updatedAt: row.updated_at,
  };
}

export function toBundlePrice(row: PriceRow): BundleTargetPriceRow {
  return {
    mode: row.mode,
    targetPriceMinor: Number(row.target_price_minor),
    currency: row.currency,
    amountKind: row.amount_kind,
    active: row.active === true,
    validFrom: row.valid_from,
    validTo: row.valid_to ?? null,
  };
}

/** An empty envelope is stored as `{}`; that is "unconstrained", not a constraint. */
export function toBundleConstraint(value: Record<string, unknown> | null) {
  if (!value || typeof value.kind !== "string" || value.kind.trim() === "") return null;
  return {
    kind: value.kind,
    version: typeof value.version === "number" ? value.version : 0,
    data: (value.data ?? {}) as Record<string, unknown>,
  };
}
