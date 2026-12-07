/**
 * The managed pages' composition root for the checkout flow: it passes the bound action transport and nothing else.
 * Views import the flow from here and never call the transport themselves.
 */
import { act } from './api.ts';
import { createBrowserCheckoutFlow, type BrowserCheckoutFlowOptions } from '../shared/checkout-browser.ts';

export function createCheckoutFlow(options: Omit<BrowserCheckoutFlowOptions, 'transport'>) {
  return createBrowserCheckoutFlow({ ...options, transport: act });
}
