import { readFileSync } from 'node:fs';
import { findPackageJSON } from 'node:module';
import { routes } from '../shared/route-table.ts';
import { applicationRoot, clientServes, managedRoot, proofPath, readClientUnit } from '../client-unit.mjs';
import type { StoreConfig } from '../shared/config.ts';

type Versions = { core: string; platform: string; outbox: string };
const offer = await import('../shared/offer.ts').catch(() => undefined);
const capabilities = await import('./offer-capabilities.ts').catch(() => undefined);
const cart = await import('../shared/cart-draft.ts').catch(() => undefined);

function version(name: keyof Versions) {
  const path = findPackageJSON('@openlup/' + name, import.meta.url);
  if (!path) throw new Error('starter_package_missing');
  const metadata = JSON.parse(readFileSync(path, 'utf8'));
  if (metadata.name !== '@openlup/' + name || typeof metadata.version !== 'string') throw new Error('starter_package_invalid');
  return metadata.version;
}

/** Local declarations only. Never infer runtime access or checkout authorization. */
export function profileCapabilities(config: StoreConfig, versions: Versions, timeline: boolean, proposal?: unknown) {
  if (!/^\d+\.\d+\.\d+$/.test(versions.platform) ||
    versions.core !== versions.platform || versions.outbox !== versions.platform) throw new Error('starter_package_mismatch');
  if (!offer || !cart || !capabilities) throw new Error('starter_offer_unavailable');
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
  const layout = applicationRoot === managedRoot ? 'full' : 'skeleton';
  const unit = readClientUnit();
  const account = config.market.locales.map(locale => {
    const path = routes.account[locale];
    return { locale, path, client: clientServes(unit, path) ? 'owned' : 'managed' };
  });
  const slide = config.renewal.subscriptionCare.actions.active.includes('slide');
  return {
    schemaVersion: 1, scope: 'local_profile', configuration: config.id,
    layout,
    operatorOutbox: {
      access: 'read_only', preview: 'starter_template_preview_unavailable', replay: 'starter_outbox_read_only',
      next: 'Inspect event status in Communications. Check delivery separately with the provider.',
    },
    customerAccount: {
      routes: account,
      clientDeclaration: proofPath,
      activeReschedule: { action: 'slide', policy: slide ? 'declared' : 'disabled',
        file: layout === 'full' ? 'owned/renewal.config.ts' : 'owned/store.config.ts',
        next: slide ? 'Sign in and read the agreement, payment blocker and edit cutoff before requesting a new date.'
          : 'Check renewal.subscriptionCare.actions.active for this profile before offering a date change.' },
      supportContact: { binding: 'supportEmail', configuration: config.supportEmail ? 'declared' : 'missing',
        file: config.soleStore ? 'your store brief: brand.supportEmail' : 'owned/store.config.ts', next: config.supportEmail ? 'Verify the displayed contact and external handling.'
          : 'Set supportEmail on the selected profile to display a contact. This does not create an inbox.' },
      runtime: 'unknown',
      recheck: 'Repeat this command on the installation, then reload the signed-in account on each route.',
    },
    packages: { versions, stockWaitTimeline: timeline ? 'observed' : 'missing' },
    renewalStock: { operation: 'operator.catalogStockList', access: 'operator', runtime: 'unknown',
      recheck: 'Open Settings as an operator. Check waiting.protectionDays, the last SKU sync and the waiting cycle before acting.' },
    operations: capabilities.offerCapabilities(config, proposal),
    declaredOffer, taxBasis, acquisition: config.quote.acquisition.enabled,
    bundles: {
      configured: config.offer.bundleOffers?.length ?? 0,
      cards: cart.bundleCards(config).map(card => ({
        code: card.code, modes: card.permittedPurchaseModes,
        pricing: 'groups' in card.contents ? card.contents.pricing : 'fixed',
      })),
      runtime: 'unknown',
      recheck: `Check offer.bundleOffers and offer.bundleSales in ${config.soleStore ? 'the function storeFromBrief' : 'owned/store.config.ts'}. Verify component stock in Settings and request a fresh quote for each mode.`,
    },
    selection: {
      version: config.offer.purchaseSelectionVersion ?? 1,
      mixed: offer.selectionRestriction(config, true, false) ?? 'requires_quote',
      independent: offer.selectionRestriction(config, false, true) ?? 'requires_quote',
    },
    renewal: { enabled: config.renewal.enabled,
      ...(taxBasis === 'tax_exclusive' ? {
        netRecovery: { action: 'merchant_review', automatic: false, reference: 'renewal',
          next: 'Match the renewal reference and customer email in Dunning & Failed Renewals. Separately reconcile the original payment, any pending attempt and the tax calculation with the providers before acting.' },
      } : {}),
      nativeRetry: taxBasis === 'tax_exclusive' ? 'net_fixed_excluded' : 'verify_retained_terms' },
    catalogue: { maximumItems: offer.starterQuoteCatalogMaxItems, activeSellable: 'unknown', includesOffOffer: true },
    runtime: { provider: 'unknown', shippingResolver: 'unknown', jobs: 'unknown', diagnostics: 'unknown' },
  };
}

if (import.meta.main) {
  const [id, format, ...extra] = process.argv.slice(2);
  let code = 'expected_profile_and_json';
  try {
    if (!id || format !== '--json' || extra.length > 1 || (extra.length && extra[0] !== '--proposal')) throw new Error(code);
    let proposal: unknown;
    if (extra.length) {
      code = 'invalid_offer_proposal';
      proposal = JSON.parse(readFileSync(0, 'utf8'));
    }
    code = 'verify_installed_packages';
    const versions = { core: version('core'), outbox: version('outbox'), platform: version('platform') };
    const subscriptions = await import('@openlup/platform/subscriptions');
    code = 'verify_configuration';
    const { selectConfiguration } = await import('../owned/store.config.ts');
    const { assertConfig } = await import('../shared/config.ts');
    const config = selectConfiguration(id);
    assertConfig(config);
    code = 'verify_profile_and_packages';
    console.log(JSON.stringify(profileCapabilities(config, versions, typeof Reflect.get(subscriptions, 'stockWaitTimeline') === 'function', proposal)));
  } catch (error) {
    const failure = error instanceof Error && 'code' in error && error.code === 'starter_client_declaration_invalid'
      && 'observed' in error && 'fix' in error && 'recheck' in error
      ? { code: error.code, file: proofPath, observed: error.observed, fix: error.fix, recheck: error.recheck }
      : { code: error instanceof Error && error.message === 'invalid_offer_proposal' ? error.message : code };
    console.log(JSON.stringify({ schemaVersion: 1, scope: 'unavailable', ...failure }));
    process.exitCode = 1;
  }
}
