import { env } from 'node:process';
import type { StoreConfig } from './config.ts';
import { configurations } from '../owned/store.config.ts';

/** Conditions selected by the starter's sandbox profiles. */
export function starterSellingConditions(supplied?: readonly StoreConfig[]): Record<string, boolean> {
  const profiles = supplied ?? (env.OPENLUP_STOREFRONT_TARGET_URL ? [] : Object.values(configurations));
  return {
    subscriptions: true,
    uses_purchase_continuation: true,
    adds_tax_at_checkout: profiles.some(config => config.purchase.taxBasis === 'tax_exclusive'),
    addresses_need_region: profiles.some(config => config.market.country === 'US' || config.purchase.taxBasis === 'tax_exclusive'),
    takes_cards: false,
  };
}
