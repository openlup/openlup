import type { AppConfigurationResponse } from '../shared/api.ts';
import { isRecord } from '../shared/offer.ts';
import { act } from '../shared/transport.ts';
import type { StarterCatalogueItem } from '../shared/catalogue-products.ts';

export { act, uncertainAction } from '../shared/transport.ts';

export async function storefrontCatalogue() {
  const result = await act('storefront.catalogue', {}, crypto.randomUUID());
  if (!result.ok) return result;
  const value = result.value;
  return isRecord(value) && Array.isArray(value.products)
    ? { ok: true as const, products: value.products as StarterCatalogueItem[] }
    : { ok: false as const, code: 'starter_response_invalid' };
}

const defaultFetchTimeoutMs = 15_000;

function composeTimeoutSignal(timeoutMs: number, signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

export async function configuration(
  options?: { signal?: AbortSignal; timeoutMs?: number },
): Promise<AppConfigurationResponse> {
  const signal = composeTimeoutSignal(options?.timeoutMs ?? defaultFetchTimeoutMs, options?.signal);
  const response = await fetch('/api/config', { credentials: 'same-origin', cache: 'no-store', signal });
  if (!response.ok) throw new Error('starter_configuration_unavailable');
  return response.json() as Promise<AppConfigurationResponse>;
}
