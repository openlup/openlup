import type { CatalogPublishedProduct, CatalogPublishedSku } from "./publicationContracts.js";

export interface PublicationTaxClassValidationInput {
  withdrawalOnly: boolean;
  typeTaxClass?: string | null | undefined;
  product: Pick<CatalogPublishedProduct, "taxClass">;
  skus: readonly Pick<CatalogPublishedSku, "id" | "status" | "lifecycleState" | "taxClassOverride">[];
  previousProduct?: Pick<CatalogPublishedProduct, "taxClass"> | null | undefined;
  previousSkus?: readonly Pick<CatalogPublishedSku, "id" | "taxClassOverride">[] | undefined;
}

/** Resolve all tax-class keys that must be active in `catalog_tax_classes` before approving or publishing. */
export function requiredActivePublicationTaxClasses(input: PublicationTaxClassValidationInput): string[] {
  const required = new Set<string>();
  const priorProductTaxClass = input.previousProduct?.taxClass ?? null;
  const priorSkuTaxClassById = new Map((input.previousSkus ?? []).map(sku => [sku.id, sku.taxClassOverride ?? null]));

  if (typeof input.product.taxClass === "string"
    && (!input.previousProduct || input.product.taxClass !== priorProductTaxClass)) {
    required.add(input.product.taxClass);
  }

  for (const sku of input.skus) {
    const hasPriorSku = priorSkuTaxClassById.has(sku.id);
    const priorOverride = priorSkuTaxClassById.get(sku.id) ?? null;
    if (typeof sku.taxClassOverride === "string" && (!hasPriorSku || sku.taxClassOverride !== priorOverride)) {
      required.add(sku.taxClassOverride);
    }
    if (input.withdrawalOnly) continue;
    const state = sku.lifecycleState ?? sku.status;
    if (state === "withdrawn" || state === "archived") continue;
    const effective = sku.taxClassOverride ?? input.product.taxClass ?? input.typeTaxClass ?? null;
    if (typeof effective === "string") required.add(effective);
  }

  return [...required].sort();
}
