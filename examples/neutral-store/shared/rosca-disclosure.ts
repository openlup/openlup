import { isPolish, type Locale } from './locales.ts';
import type { OfferQuote } from './offer.ts';

export const MAX_DISCLOSURE_BYTES = 65_536;
export const ROSCA_DISCLOSURE_VERSION_PREFIX = 'rosca-arl-v1';

// These checkout.create refusals precede the order write and invalidate the displayed notice.
export const disclosureRefusals = Object.freeze({
  subscription_disclosure_required: 'refused',
  subscription_disclosure_mismatch: 'refused',
  subscription_disclosure_too_large: 'refused',
});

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
  const schedule = quote.renewalSchedule;
  const phased = schedule?.changesAfterSecond;
  const shippingMinor = schedule?.nextShippingMinor ?? quote.shippingMinor;
  const netProductMinor = schedule ? schedule.nextTotalMinor - shippingMinor
    : quote.productPayableMinor ?? Math.max(0, quote.subtotalMinor - quote.discountMinor);
  const taxMinor = quote.taxMinor ?? 0;
  const pl = isPolish(locale);
  const charge = (total: number, shipping: number) => pl
    ? `${money(total)} (w tym dostawa ${money(shipping)})`
    : `${money(total)} (including ${money(shipping)} shipping)`;
  const recurring = schedule?.nextTotalMinor ?? quote.totalMinor;
  const terms = phased ? (pl
    ? `Dziś płacisz ${money(quote.totalMinor)}. Drugie obciążenie po ${cadenceDays} dniach od płatności wyniesie ${charge(schedule.nextTotalMinor, schedule.nextShippingMinor)}. `
      + `Trzecie po kolejnych ${cadenceDays} dniach wyniesie ${charge(schedule.regularTotalMinor, schedule.regularShippingMinor)}. `
      + `Następnie ta kwota będzie pobierana co ${schedule.regularCadenceDays} dni do anulowania. Kwoty uwzględniają podatek. `
      + `Opóźniona dostawa może przesunąć termin na później. Anuluj online przed kolejnym obciążeniem na stronie ${cancelPath}.`
    : `You pay ${money(quote.totalMinor)} today. The second charge ${cadenceDays} days after payment is ${charge(schedule.nextTotalMinor, schedule.nextShippingMinor)}. `
      + `The third charge after another ${cadenceDays} days is ${charge(schedule.regularTotalMinor, schedule.regularShippingMinor)}. `
      + `You authorize this regular amount every ${schedule.regularCadenceDays} days thereafter until canceled. Prices include tax. `
      + `A late delivery may delay the next charge. Cancel online before your next charge at ${cancelPath}.`)
    : pl
    ? (pricingMode === 'net_fixed'
      ? `Warunki płatności cyklicznej: subskrypcja odnawia się automatycznie co ${cadenceDays} dni do momentu jej anulowania. `
        + `Ustalona podstawa cykliczna netto: produkty ${money(netProductMinor)}, dostawa ${money(shippingMinor)}; `
        + `należny podatek od sprzedaży jest obliczany przy każdym odnowieniu na podstawie adresu dostawy `
        + `(dzisiejsza kwota łącznie z podatkiem ${money(taxMinor)}: ${money(quote.totalMinor)}). `
        + `Możesz anulować online jednym kliknięciem w dowolnym momencie przed kolejnym obciążeniem na stronie ${cancelPath}.`
      : `Warunki płatności cyklicznej: subskrypcja odnawia się automatycznie co ${cadenceDays} dni od płatności do anulowania. `
        + `Kwota odnowienia: ${charge(recurring, shippingMinor)} z podatkiem. Opóźniona dostawa może przesunąć termin na później. `
        + `Możesz anulować online jednym kliknięciem w dowolnym momencie przed kolejnym obciążeniem na stronie ${cancelPath}.`)
    : (pricingMode === 'net_fixed'
      ? `Automatic renewal terms: your subscription renews automatically every ${cadenceDays} days until canceled. `
        + `Agreed recurring net basis: merchandise ${money(netProductMinor)} + shipping ${money(shippingMinor)}; `
        + `applicable sales tax is calculated at each renewal based on your shipping address `
        + `(today's total including ${money(taxMinor)} sales tax: ${money(quote.totalMinor)}). `
        + `You authorize recurring off-session card charges on your agreed terms until you cancel. `
        + `Cancel online in 1 click anytime before your next charge at ${cancelPath}.`
      : `Automatic renewal terms: your subscription renews automatically every ${cadenceDays} days from payment until canceled. `
        + `Recurring total: ${charge(recurring, shippingMinor)} including tax. A late delivery may delay the next charge. `
        + `You authorize recurring charges until you cancel online anytime before your next charge at ${cancelPath}.`);

  const items = quote.purchaseSelection?.lines;
  const summary = (mode: 'one_time' | 'subscription') => items?.filter(line => line.mode === mode)
    .map(line => `${line.bundle?.code ?? line.sku} × ${line.quantity}`).join(', ');
  const renderedDisclosure = items?.some(line => line.mode === 'one_time')
    ? (pl
      ? `Dziś płacisz ${money(quote.totalMinor)}. Tylko dziś kupujesz ${summary('one_time')}. W każdej dostawie otrzymasz ${summary('subscription')}. `
      : `You pay ${money(quote.totalMinor)} today. Today only — ${summary('one_time')}. Every delivery — ${summary('subscription')}. `) + terms
    : terms;
  const byteLength = utf8ByteLength(renderedDisclosure);
  if (byteLength < 1 || byteLength > MAX_DISCLOSURE_BYTES) {
    throw new Error('subscription_disclosure_too_large');
  }
  const revision = legalRevision.trim() || 'v1';
  const disclosureVersion = schedule
    ? `${ROSCA_DISCLOSURE_VERSION_PREFIX}:${schedule.revision}:${revision}`.slice(0, 128)
    : `${ROSCA_DISCLOSURE_VERSION_PREFIX}:${revision}`.slice(0, 128);
  return {
    disclosureVersion,
    renderedDisclosure,
    byteLength,
    cadenceDays,
    pricingMode,
    cancelPath,
  };
}
