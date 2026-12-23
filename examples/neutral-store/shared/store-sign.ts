import { storeMode, type StoreConfig } from './config.ts';
import { insertAfterBody } from './fixture-banner.ts';

const signs = { en: 'Test store. No real payment is taken.', pl: 'Sklep testowy. Nie pobieramy prawdziwych płatności.' } as const;

/** The first line of each page and mail of a test store. Other modes have no sign. */
export function storeSign(config: Pick<StoreConfig, 'mode' | 'legal'>, locale: string): string | undefined {
  if (storeMode(config).mode !== 'test_store') return;
  return /^pl(?:-|$)/iu.test(locale) ? signs.pl : signs.en;
}

/** The lines that mail delivery accepts, or nothing outside a test store. */
export const storeMailSigns = (config: Pick<StoreConfig, 'mode' | 'legal'>): readonly string[] | undefined =>
  storeMode(config).mode === 'test_store' ? Object.values(signs) : undefined;

export function signMail(config: Pick<StoreConfig, 'mode' | 'legal'>, body: string, locale: string): string {
  const sign = storeSign(config, locale);
  return sign ? `${sign}\n${body}` : body;
}

/** Undefined when the page has no safe place for the sign. The colours do not depend on the store's own styles. */
export function addStoreSign(html: string, sign: string): string | undefined {
  return insertAfterBody(html, '<aside data-openlup-store-sign role="status" style="display:block!important;position:relative;z-index:2147483647;'
    + `padding:.5rem 1rem;background:#7a1f1f;color:#fff;font:600 1rem/1.4 sans-serif;text-align:center">${sign}</aside>`);
}
