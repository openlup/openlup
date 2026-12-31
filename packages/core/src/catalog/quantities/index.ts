/** A physical quantity uses positive decimal strings; its dimension never changes.
 * @experimental
 */
export type CatalogQuantityDimension = "mass" | "volume" | "count";
/** @experimental */
export interface CatalogQuantity { dimension: CatalogQuantityDimension; unscaled: string; scale: number; unit: string }
/** @experimental */
export type CatalogCanonicalUnit = "openlup:g" | "openlup:ml" | "openlup:piece";
/** Exact decimal multiplier to the dimension's canonical unit.
 * @experimental
 */
export interface CatalogUnitFactor { canonicalUnit: CatalogCanonicalUnit; unscaled: string; scale: number }
