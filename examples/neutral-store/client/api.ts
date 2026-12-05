import { isRecord } from '../shared/offer.ts';
import { actWithNewKey } from '../shared/transport.ts';
import type { StarterCatalogueItem } from '../shared/catalogue-products.ts';

export { act, actWithNewKey, browserIdentifierUnavailable, configuration, createBrowserIdentifier, uncertainAction } from '../shared/transport.ts';
export { isOperationValue, operationTypes, type OperationInput, type OperationValue, type TypedOperation } from '../shared/operation-types.ts';

export async function storefrontCatalogue() {
  const result = await actWithNewKey('storefront.catalogue', {});
  if (!result.ok) return result;
  const value = result.value;
  return isRecord(value) && Array.isArray(value.products)
    ? { ok: true as const, products: value.products as StarterCatalogueItem[] }
    : { ok: false as const, code: 'starter_response_invalid' };
}
