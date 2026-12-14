import type { ReactElement } from 'react';
import { renderToString } from 'react-dom/server';
import { productWithOffersLd, serializeJsonLd, type ProductOfferFacts } from '@openlup/platform/marketing';
import type { StoreConfig } from '@starter/shared/config';
import { selectCatalogueProduct } from '@starter/shared/cart-draft';
import type { StarterCatalogueItem } from '@starter/shared/catalogue-products';
import type { Locale } from '@starter/shared/locales';
import { productPath, resolveRoute } from '@starter/shared/routes';
import { CatalogView, HomeView, NotFoundView, ProductView, StoreHeader } from './storefront-views';
import { ReturnsView, TermsView } from './terms';

export interface StorefrontSsrInput {
  readonly url: string; readonly origin: string; readonly config: StoreConfig;
  readonly catalogueProducts: readonly StarterCatalogueItem[]; readonly catalogueError: string | null;
  readonly offersBySku?: Readonly<Record<string, readonly ProductOfferFacts[]>>;
}

export interface StorefrontSsrResult {
  readonly status: 200 | 404; readonly lang: Locale; readonly title: string;
  readonly canonicalUrl: string | null; readonly appHtml: string; readonly jsonLd: string | null; readonly stateJson: string;
}

const escapeJsonScript = (value: unknown): string => JSON.stringify(value).replace(/[<>&\u2028\u2029]/gu, ch => ({
  '<': '\\u003c', '>': '\\u003e', '&': '\\u0026', '\u2028': '\\u2028', '\u2029': '\\u2029',
}[ch]!));

export function renderStorefrontPage(input: StorefrontSsrInput): StorefrontSsrResult {
  const { config, catalogueError } = input;
  const catalogueProducts = catalogueError ? [] : input.catalogueProducts;
  const parsed = new URL(input.url, input.origin);
  const route = resolveRoute(parsed.pathname, config.market);
  const locale = route.locale, selections = parsed.searchParams.getAll('sku');
  const notFoundTitle = `${locale === 'pl' ? 'Nie znaleziono strony' : 'Page not found'} — ${config.brand.name}`;
  let status: 200 | 404 = 200, title = config.brand.name, canonicalUrl: string | null = new URL(parsed.pathname, input.origin).href, jsonLd: string | null = null;
  let page: ReactElement;
  if (route.key === 'home') {
    page = <HomeView config={config} locale={locale} products={catalogueProducts} catalogueError={catalogueError} />;
    title = `${config.copy.heroTitle[locale]} — ${config.brand.name}`;
  } else if (route.key === 'catalog') {
    page = <CatalogView config={config} locale={locale} products={catalogueProducts} catalogueError={catalogueError} />;
    title = `${locale === 'pl' ? 'Katalog' : 'Catalog'} — ${config.brand.name}`;
  } else if (route.key === 'product') {
    const product = selections.length <= 1 ? selectCatalogueProduct(catalogueProducts, route.slug ?? '', selections[0] ?? null) : undefined;
    const offers = product ? input.offersBySku?.[product.sku] : undefined;
    if (!product) {
      status = 404; canonicalUrl = null; title = notFoundTitle;
    } else {
      canonicalUrl = new URL(productPath(product.slug, locale), input.origin).href;
      title = `${product.name[locale]} — ${config.brand.name}`;
      if (offers?.length) {
        const images = product.media ? [new URL(product.media, input.origin).href] : [];
        jsonLd = serializeJsonLd(productWithOffersLd(input.origin, {
          url: canonicalUrl, name: product.name[locale], inLanguage: locale, brandName: config.brand.name, images, sku: product.sku,
        }, offers));
      }
    }
    page = <ProductView config={config} locale={locale} products={catalogueProducts} slug={route.slug ?? ''} selections={selections} catalogueError={catalogueError} offers={offers} />;
  } else if (route.key === 'returns') {
    title = `${locale === 'pl' ? 'Zwroty i wymiana' : 'Returns & Exchanges'} — ${config.brand.name}`;
    page = <ReturnsView locale={locale} returnsDays={config.legal.returnsDays} />;
  } else if (route.key === 'terms') {
    title = `${locale === 'pl' ? 'Regulamin' : 'Terms'} — ${config.brand.name}`;
    page = <TermsView locale={locale} returnsDays={config.legal.returnsDays} />;
  } else {
    status = 404; canonicalUrl = null; title = notFoundTitle;
    page = <NotFoundView locale={locale} />;
  }
  return {
    status, lang: locale, title, canonicalUrl, jsonLd,
    appHtml: renderToString(<><StoreHeader config={config} locale={locale} />{page}</>),
    stateJson: escapeJsonScript({ catalogueProducts, catalogueError, ...(input.offersBySku ? { offersBySku: input.offersBySku } : {}) }),
  };
}
