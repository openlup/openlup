import type { CatalogPriceSetupRefusal } from "./catalogPriceSetup.js";

/** Price entry amount basis kind supported by V2 price setup.
 * @experimental
 */
export type CatalogPriceSetupAmountKind = "gross" | "net";

/** Price list tax basis expected by a V2 base price setup command.
 * @experimental
 */
export type CatalogPriceSetupAmountBasis = "tax_inclusive" | "tax_exclusive";

/** Immediate, positive, basis-aware base price replacement for one-time SKUs.
 * @experimental
 */
export interface CatalogPriceSetupCommandV2 {
  schemaVersion: 2;
  commandKey: string;
  variantId: string;
  priceListId: string;
  mode: "one_time";
  minQty: 1;
  amountKind: CatalogPriceSetupAmountKind;
  expectedListAmountBasis: CatalogPriceSetupAmountBasis;
  unitPriceMinor: number;
  expected:
    | { entryId: null; unitPriceMinor: null; amountKind: null }
    | { entryId: string; unitPriceMinor: number; amountKind: CatalogPriceSetupAmountKind };
}

/** @experimental */
export interface CatalogPriceSetupEntryV2 {
  entryId: string;
  unitPriceMinor: number;
  validFrom: string;
  amountKind: CatalogPriceSetupAmountKind;
}

/** @experimental */
export interface CatalogPriceSetupReceiptV2 {
  commandKey: string;
  variantId: string;
  priceListId: string;
  actorId: string;
  amountBasis: CatalogPriceSetupAmountBasis;
  previous: CatalogPriceSetupEntryV2 | null;
  current: CatalogPriceSetupEntryV2;
}

/** @experimental */
export type CatalogPriceSetupApplyResultV2 =
  | { outcome: "committed" | "replayed"; receipt: CatalogPriceSetupReceiptV2 }
  | CatalogPriceSetupRefusal;
