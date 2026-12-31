import { existsSync } from 'node:fs';
import { env } from 'node:process';
import type { StoreBrief } from '@openlup/platform/lifecycle/contracts';
import type { StoreConfig } from './config.ts';
import { configurations } from '../owned/store.config.ts';
import { sellsMode } from './subscription-offer.ts';

export const simulatedPayments = 'simulator';

/** The providers that the brief of this store names. A store without a brief names none. */
export async function requestedProviders(file = new URL('../owned/brief.ts', import.meta.url)): Promise<Partial<StoreBrief['providers']> | undefined> {
  if (!existsSync(file)) return;
  const { brief } = await import(file.href) as { brief?: StoreBrief | null };
  return brief?.providers;
}

/** Conditions selected by the starter's profiles and the payment provider that the store asked for. */
export function starterSellingConditions(supplied?: readonly StoreConfig[], payments?: string): Record<string, boolean> {
  const profiles = supplied ?? (env.OPENLUP_STOREFRONT_TARGET_URL ? [] : Object.values(configurations));
  const takesCards = payments !== undefined
    ? payments !== simulatedPayments
    : profiles.some(config => config.briefProviders !== undefined && config.briefProviders.payments !== simulatedPayments);
  return {
    subscriptions: profiles.length === 0 ? true : profiles.some(config => sellsMode(config, 'subscription')),
    uses_purchase_continuation: true,
    adds_tax_at_checkout: profiles.some(config => config.purchase.taxBasis === 'tax_exclusive'),
    addresses_need_region: profiles.some(config => config.market.country === 'US' || config.purchase.taxBasis === 'tax_exclusive'),
    takes_cards: takesCards,
  };
}
