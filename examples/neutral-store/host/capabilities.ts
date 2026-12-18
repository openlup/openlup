import { readFileSync } from 'node:fs';
import { findPackageJSON } from 'node:module';
import { applicationRoot, managedRoot } from '../client-unit.mjs';
import type { StoreConfig } from '../shared/config.ts';

type Versions = { core: string; platform: string; outbox: string };
const offer = await import('../shared/offer.ts').catch(() => undefined);

function version(name: keyof Versions) {
  const path = findPackageJSON('@openlup/' + name, import.meta.url);
  if (!path) throw new Error('starter_package_missing');
  const metadata = JSON.parse(readFileSync(path, 'utf8'));
  if (metadata.name !== '@openlup/' + name || typeof metadata.version !== 'string') throw new Error('starter_package_invalid');
  return metadata.version;
}

/** Local declarations only. Never infer runtime access or checkout authorization. */
export function profileCapabilities(config: StoreConfig, versions: Versions, timeline: boolean) {
  if (!/^\d+\.\d+\.\d+$/.test(versions.platform) ||
    versions.core !== versions.platform || versions.outbox !== versions.platform) throw new Error('starter_package_mismatch');
  if (!offer) throw new Error('starter_offer_unavailable');
  const { taxBasis = 'tax_inclusive' } = config.purchase;
  if ((taxBasis !== 'tax_inclusive' && taxBasis !== 'tax_exclusive') ||
    (config.offer.purchaseSelectionVersion !== undefined && config.offer.purchaseSelectionVersion !== 2) ||
    typeof config.quote.acquisition.enabled !== 'boolean' || typeof config.renewal.enabled !== 'boolean') {
    throw new Error('starter_configuration_invalid');
  }
  const { products, shippingMinor, freeShippingFromMinor } = config.offer;
  const declaredOffer = {
    currency: config.market.currency, shippingMinor, freeShippingFromMinor,
    products: products.length, oneTime: 0, subscription: 0, both: 0,
  };
  for (const product of products) {
    const once = product.permittedPurchaseModes.includes('one_time');
    const recurring = product.permittedPurchaseModes.includes('subscription');
    if (once) declaredOffer.oneTime++;
    if (recurring) declaredOffer.subscription++;
    if (once && recurring) declaredOffer.both++;
  }
  return {
    schemaVersion: 1, scope: 'local_profile', configuration: config.id,
    layout: applicationRoot === managedRoot ? 'full' : 'skeleton',
    packages: { versions, stockWaitTimeline: timeline ? 'observed' : 'missing' },
    declaredOffer, taxBasis, acquisition: config.quote.acquisition.enabled,
    selection: {
      version: config.offer.purchaseSelectionVersion ?? 1,
      mixed: offer.selectionRestriction(config, true, false) ?? 'requires_quote',
      independent: offer.selectionRestriction(config, false, true) ?? 'requires_quote',
    },
    renewal: { enabled: config.renewal.enabled,
      nativeRetry: taxBasis === 'tax_exclusive' ? 'net_fixed_excluded' : 'verify_retained_terms' },
    catalogue: { maximumItems: offer.starterQuoteCatalogMaxItems, activeSellable: 'unknown', includesOffOffer: true },
    runtime: { provider: 'unknown', shippingResolver: 'unknown', jobs: 'unknown', diagnostics: 'unknown' },
  };
}

if (import.meta.main) {
  const [id, format, ...extra] = process.argv.slice(2);
  let code = 'expected_profile_and_json';
  try {
    if (!id || format !== '--json' || extra.length) throw new Error(code);
    code = 'verify_installed_packages';
    const versions = { core: version('core'), outbox: version('outbox'), platform: version('platform') };
    const subscriptions = await import('@openlup/platform/subscriptions');
    code = 'verify_configuration';
    const { selectConfiguration } = await import('../owned/store.config.ts');
    const { assertConfig } = await import('../shared/config.ts');
    const config = selectConfiguration(id);
    assertConfig(config);
    code = 'verify_profile_and_packages';
    console.log(JSON.stringify(profileCapabilities(config, versions, typeof Reflect.get(subscriptions, 'stockWaitTimeline') === 'function')));
  } catch {
    console.log(JSON.stringify({ schemaVersion: 1, scope: 'unavailable', code }));
    process.exitCode = 1;
  }
}
