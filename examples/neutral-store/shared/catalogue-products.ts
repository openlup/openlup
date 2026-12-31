import type { CatalogAttributeValue } from '@openlup/platform/catalog/read-contracts';
import type { Product } from './config.ts';

type Identifier = Product['physical']['primaryUnitIdentifier'];
export type StarterCatalogueItem = Product & {
  recurring?: { unitPrice: Product['unitPrice']; cadenceDays: number[]; minQuantity: number; maxQuantity: number };
  variantTitle?: string;
  minQuantity?: number;
  attributes?: Readonly<Record<string, CatalogAttributeValue>>;
  physical: Product['physical'] & { primaryUnitIdentifier: Identifier | (NonNullable<Identifier> & { internal: boolean }) };
};

export function selectCatalogueProduct(products: readonly StarterCatalogueItem[], slug: string, sku: string | null) {
  if (sku === null) return products.find(product => product.slug === slug);
  const matches = products.filter(product => product.slug === slug && product.sku === sku);
  return matches.length === 1 ? matches[0] : undefined;
}
