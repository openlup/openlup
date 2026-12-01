import { z } from "zod";
import { CATALOG_PRICE_SETUP_MAX_MINOR, catalogPriceSetupRefusalSchema } from "./catalogPriceSetupSchemas.js";

const id = z.guid().refine((value) => value === value.toLowerCase(), "UUID must be lowercase");
const commandKey = z.string().min(1).max(240).refine((value) => value.trim() === value, "command key must be trimmed");
const amount = z.number().int().min(0).max(CATALOG_PRICE_SETUP_MAX_MINOR);
const positiveAmount = z.number().int().min(1).max(CATALOG_PRICE_SETUP_MAX_MINOR);
const timestamp = z.string().datetime({ offset: true });

/** @experimental */
export const catalogPriceSetupAmountKindSchema = z.enum(["gross", "net"]);

/** @experimental */
export const catalogPriceSetupAmountBasisSchema = z.enum(["tax_inclusive", "tax_exclusive"]);

/** @experimental */
export const catalogPriceSetupEntryV2Schema = z.object({
  entryId: id,
  unitPriceMinor: amount,
  validFrom: timestamp,
  amountKind: catalogPriceSetupAmountKindSchema,
}).strict();

/** The base the caller saw: none yet, or one effective row, its amount, and its amount kind.
 * @experimental
 */
export const catalogPriceSetupExpectedV2Schema = z.union([
  z.object({ entryId: z.null(), unitPriceMinor: z.null(), amountKind: z.null() }).strict(),
  z.object({ entryId: id, unitPriceMinor: amount, amountKind: catalogPriceSetupAmountKindSchema }).strict(),
]);

/** One exact-SKU basis-aware base price: gross/tax_inclusive or net/tax_exclusive, one-time, minQty 1.
 * @experimental
 */
export const catalogPriceSetupCommandV2Schema = z.object({
  schemaVersion: z.literal(2),
  commandKey,
  variantId: id,
  priceListId: id,
  mode: z.literal("one_time"),
  minQty: z.literal(1),
  amountKind: catalogPriceSetupAmountKindSchema,
  expectedListAmountBasis: catalogPriceSetupAmountBasisSchema,
  unitPriceMinor: positiveAmount,
  expected: catalogPriceSetupExpectedV2Schema,
}).strict().refine(
  (value) => (value.expectedListAmountBasis === "tax_exclusive" && value.amountKind === "net")
    || (value.expectedListAmountBasis === "tax_inclusive" && value.amountKind === "gross"),
  "amountKind must align with expectedListAmountBasis",
);

/** @experimental */
export const catalogPriceSetupReceiptV2Schema = z.object({
  commandKey,
  variantId: id,
  priceListId: id,
  actorId: id,
  amountBasis: catalogPriceSetupAmountBasisSchema,
  previous: catalogPriceSetupEntryV2Schema.nullable(),
  current: catalogPriceSetupEntryV2Schema,
}).strict().refine(
  (value) => (value.amountBasis === "tax_exclusive" && value.current.amountKind === "net")
    || (value.amountBasis === "tax_inclusive" && value.current.amountKind === "gross"),
  "current.amountKind must align with amountBasis",
);

/** @experimental */
export const catalogPriceSetupApplyResultV2Schema = z.union([
  z.object({ outcome: z.enum(["committed", "replayed"]), receipt: catalogPriceSetupReceiptV2Schema }).strict(),
  catalogPriceSetupRefusalSchema,
]);

/** @experimental */
export type CatalogPriceSetupCommandV2 = z.infer<typeof catalogPriceSetupCommandV2Schema>;
/** @experimental */
export type CatalogPriceSetupEntryV2 = z.infer<typeof catalogPriceSetupEntryV2Schema>;
/** @experimental */
export type CatalogPriceSetupReceiptV2 = z.infer<typeof catalogPriceSetupReceiptV2Schema>;
/** @experimental */
export type CatalogPriceSetupApplyResultV2 = z.infer<typeof catalogPriceSetupApplyResultV2Schema>;

/**
 * The exact bytes the V2 command routine fingerprints: a valid V2 command as JSON with sorted
 * keys. Throws on anything the V2 schema refuses.
 * @experimental
 */
export function canonicalCatalogPriceSetupCommandV2(input: unknown): string {
  return JSON.stringify(sortKeys(catalogPriceSetupCommandV2Schema.parse(input)));
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.keys(value).sort()
    .map((key) => [key, sortKeys((value as Record<string, unknown>)[key])]));
}
