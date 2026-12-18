import { addBundle, addProduct } from '../shared/cart-draft.ts';
import type { BundleCard, StoreConfig } from '../shared/config.ts';
import { emptyCart, validateCheckoutCart, type PurchaseSelection } from '../shared/offer.ts';

export const pick: BundleCard = {
  code: 'PICK', title: { en: 'Choose six', pl: 'Wybierz sześć' },
  permittedPurchaseModes: ['subscription'], fixtureTargetMinor: 7799,
  contents: { pricing: 'fixed', groups: [
    { quantity: 2, skus: ['ASTER-DAWN-60', 'ASTER-NOON-60'] },
    { quantity: 4, skus: ['ASTER-DUSK-30'] },
  ] },
};

export function configureBox(config: StoreConfig, slots: readonly string[], extraSku?: string): PurchaseSelection | undefined {
  const box = addBundle(config, emptyCart(config), pick, 'subscription', slots);
  if (!box) return;

  const extra = config.offer.products.find(product => product.sku === extraSku);
  // addProduct falls back to subscription when one-time purchase is unavailable.
  if (extraSku !== undefined && !extra?.permittedPurchaseModes.includes('one_time')) return;
  const checked = validateCheckoutCart(config, extra ? addProduct(config, box, extra, 1) : box);
  return checked.ok ? checked.selection : undefined;
}
