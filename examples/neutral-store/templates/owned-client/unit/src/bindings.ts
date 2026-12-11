import { act, actWithNewKey } from '@starter/shared/transport';
import { createBrowserCheckoutFlow, type BrowserCheckoutFlowOptions } from '@starter/shared/checkout-browser';
export type {
  OperationInput,
  OperationValue,
  StoreOperationTypes,
  TypedOperation,
  TypedStoreOperation,
} from '@starter/shared/api';
export { actWithNewKey };

/**
 * The client's composition root for the starter checkout flow: it passes the bound action transport and nothing
 * else. Views import the flow from here, render its snapshot and never send an operation themselves.
 */
export function createCheckoutFlow(options: Omit<BrowserCheckoutFlowOptions, 'transport'>) {
  return createBrowserCheckoutFlow({ ...options, transport: act });
}
