import type { StoreConfig, Locale } from '../shared/config.ts';
import type { HostCapabilities } from '../shared/api.ts';
import type { CheckoutSelection } from '../shared/offer.ts';
import type { CopyKey } from '../owned/copy.ts';
import type { ResolvedRoute } from '../shared/routes.ts';
import type { CustomizationFragments } from '../owned/fragments.ts';
import type { StarterCatalogueItem } from '../shared/catalogue-products.ts';

export interface PageContext {
  config: StoreConfig;
  locale: Locale;
  route: ResolvedRoute;
  query: URLSearchParams;
  catalogueProducts: readonly StarterCatalogueItem[];
  catalogueError?: string;
  /** False while the storefront catalogue request is open; absent means validate against the products at hand. */
  catalogueSettled?: boolean;
  fragments: CustomizationFragments & {
    /** Select existing offer codes for this exact SKU. The managed client owns purchase behavior. */
    productBundleCodes?(sku: string): readonly string[];
  };
  t: (key: CopyKey) => string;
  money: (minor: number) => string;
  accountCart?: ReturnType<typeof import('./account-cart.ts').bindAccountCart>;
  capabilities?: HostCapabilities;
  getCart: () => CheckoutSelection;
  setCart: (cart: CheckoutSelection) => void;
  navigate: (path: string, options?: { replace?: boolean }) => void;
  /** Registers a callback that client routing runs before it replaces this page; a page stops its timers there. */
  onDispose: (callback: () => void) => void;
}
