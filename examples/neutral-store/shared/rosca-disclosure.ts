import type { Locale } from './locales.ts';
import type { OfferQuote } from './offer.ts';

export const MAX_DISCLOSURE_BYTES = 65_536;
export const ROSCA_DISCLOSURE_VERSION_PREFIX = 'rosca-arl-v1';

export interface RoscaDisclosure {
  readonly disclosureVersion: string;
  readonly renderedDisclosure: string;
  readonly byteLength: number;
  readonly cadenceDays: number;
  readonly pricingMode: 'net_fixed' | 'gross_fixed';
  readonly cancelPath: string;
}

const encoder = new TextEncoder();

export function utf8ByteLength(text: string): number {
  return encoder.encode(text).byteLength;
}

/**
 * Builds the clear, conspicuous inline recurring-billing disclosure required before
 * payment entry for subscription checkout (ROSCA / CA ARL).
 * Enforces `1 <= UTF-8 bytes <= 65536`.
 */
export function buildRoscaDisclosure(input: {
  quote: Omit<OfferQuote, 'taxMinor' | 'taxIncluded'>
    & { taxMinor?: number | undefined; taxIncluded?: boolean | undefined };
  locale: Locale;
  legalRevision: string;
  money: (minor: number) => string;
  cancelPath: string;
}): RoscaDisclosure {
  const { quote, locale, legalRevision, money, cancelPath } = input;
  if (quote.mode !== 'subscription' || !Number.isSafeInteger(quote.cadenceDays) || (quote.cadenceDays ?? 0) <= 0) {
    throw new Error('subscription_disclosure_required');
  }
  const cadenceDays = quote.cadenceDays!;
  const pricingMode: 'net_fixed' | 'gross_fixed' = quote.taxIncluded === false ? 'net_fixed' : 'gross_fixed';
  const netProductMinor = quote.productPayableMinor ?? Math.max(0, quote.subtotalMinor - quote.discountMinor);
  const shippingMinor = quote.shippingMinor;
  const taxMinor = quote.taxMinor ?? 0;

  const renderedDisclosure = locale === 'pl'
    ? (pricingMode === 'net_fixed'
      ? `Warunki płatności cyklicznej: subskrypcja odnawia się automatycznie co ${cadenceDays} dni do momentu jej anulowania. `
        + `Ustalona podstawa cykliczna netto: produkty ${money(netProductMinor)}, dostawa ${money(shippingMinor)}; `
        + `należny podatek od sprzedaży jest obliczany przy każdym odnowieniu na podstawie adresu dostawy `
        + `(dzisiejsza kwota łącznie z podatkiem ${money(taxMinor)}: ${money(quote.totalMinor)}). `
        + `Możesz anulować online jednym kliknięciem w dowolnym momencie przed kolejnym obciążeniem na stronie ${cancelPath}.`
      : `Warunki płatności cyklicznej: subskrypcja odnawia się automatycznie co ${cadenceDays} dni do momentu jej anulowania. `
        + `Kwota odnowienia: ${money(quote.totalMinor)} (z podatkiem). `
        + `Możesz anulować online jednym kliknięciem w dowolnym momencie przed kolejnym obciążeniem na stronie ${cancelPath}.`)
    : (pricingMode === 'net_fixed'
      ? `Automatic renewal terms: your subscription renews automatically every ${cadenceDays} days until canceled. `
        + `Agreed recurring net basis: merchandise ${money(netProductMinor)} + shipping ${money(shippingMinor)}; `
        + `applicable sales tax is calculated at each renewal based on your shipping address `
        + `(today's total including ${money(taxMinor)} sales tax: ${money(quote.totalMinor)}). `
        + `You authorize recurring off-session card charges on your agreed terms until you cancel. `
        + `Cancel online in 1 click anytime before your next charge at ${cancelPath}.`
      : `Automatic renewal terms: your subscription renews automatically every ${cadenceDays} days until canceled. `
        + `Recurring total: ${money(quote.totalMinor)} (taxes included). `
        + `You authorize recurring charges until you cancel online anytime before your next charge at ${cancelPath}.`);

  const byteLength = utf8ByteLength(renderedDisclosure);
  if (byteLength < 1 || byteLength > MAX_DISCLOSURE_BYTES) {
    throw new Error('subscription_disclosure_too_large');
  }
  const revision = legalRevision.trim() || 'v1';
  const disclosureVersion = `${ROSCA_DISCLOSURE_VERSION_PREFIX}:${revision}`.slice(0, 128);
  return {
    disclosureVersion,
    renderedDisclosure,
    byteLength,
    cadenceDays,
    pricingMode,
    cancelPath,
  };
}
