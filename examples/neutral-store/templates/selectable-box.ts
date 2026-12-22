import type { StoreConfig } from '../shared/config.ts';

/**
 * Copy to owned/selectable-box.ts in a separate supplements demo before first install.
 * In owned/store.config.ts, after building configurations, set
 * configurations.supplements = selectableBoxProfile(configurations.supplements!).
 * The operator publishes each native version and its target independently.
 */
export function selectableBoxProfile(source: StoreConfig): StoreConfig {
  const config = structuredClone(source);
  config.features.acquisition = false;
  config.quote.acquisition.enabled = false;
  config.offer.purchaseSelectionVersion = 2;
  config.offer.bundleOffers = [{
    code: 'SIX', nativeVersions: ['SIX-V1', 'SIX-V2', 'SIX-V3', 'SIX-V4'],
    title: { en: 'Choose six', pl: 'Wybierz sześć' },
    permittedPurchaseModes: ['one_time', 'subscription'], fixtureTargetMinor: 7799,
    contents: { pricing: 'fixed', groups: [
      { quantity: 6, skus: ['ASTER-DAWN-60', 'ASTER-NOON-60', 'ASTER-DUSK-30'] },
    ] },
  }];
  return config;
}
