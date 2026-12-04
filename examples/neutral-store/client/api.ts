import { isRecord } from '../shared/offer.ts';
import { act } from '../shared/transport.ts';
import type { StarterCatalogueItem } from '../shared/catalogue-products.ts';

export { act, configuration, uncertainAction } from '../shared/transport.ts';
export { isOperationValue, operationTypes, type OperationInput, type OperationValue, type TypedOperation } from '../shared/operation-types.ts';

export async function storefrontCatalogue() {
  const result = await act('storefront.catalogue', {}, crypto.randomUUID());
  if (!result.ok) return result;
  const value = result.value;
  return isRecord(value) && Array.isArray(value.products)
    ? { ok: true as const, products: value.products as StarterCatalogueItem[] }
    : { ok: false as const, code: 'starter_response_invalid' };
}
