import { formatAmount, toDisplayAmount, projectQuoteView, type QuoteDisclosureKind, type QuoteNotAcceptableReason, type QuoteView } from '@openlup/platform/storefront';
import { groupedRenewalItems } from '../shared/rosca-disclosure.ts';
import type { PurchaseSelection, RenewalSchedule } from '../shared/offer.ts';
import type { PurchaseMode } from '../shared/config.ts';

type DisclosureLocale = 'en' | 'pl';

export interface QuoteViewProjectionInput {
  readonly mode: PurchaseMode;
  readonly currency: string;
  readonly locale?: string | undefined;
  readonly subtotalMinor: number;
  readonly discountMinor: number;
  readonly modeDiscountMinor: number;
  readonly shippingMinor: number;
  readonly taxMinor?: number;
  readonly taxIncluded?: boolean;
  readonly totalMinor: number;
  readonly secondTotalMinor?: number;
  readonly renewalSchedule?: RenewalSchedule | undefined;
  readonly cadenceDays: number | null;
  readonly purchaseSelection?: PurchaseSelection;
  readonly lines: readonly {
    readonly sku: string; readonly quantity: number; readonly lineMinor: number;
    readonly mode?: PurchaseMode; readonly label?: string; readonly lineKey?: string; readonly bundleLineKey?: string | undefined;
  }[];
  readonly validUntil?: string | null;
  readonly quoteAcceptance?: string | null;
  readonly termsRevision?: string | null;
  readonly notAcceptableReason?: QuoteNotAcceptableReason | null;
}

function subscriptionDisclosures(
  input: QuoteViewProjectionInput,
  recurringAmountMinor: number | null,
  locale: DisclosureLocale,
): readonly {
  readonly kind: QuoteDisclosureKind;
  readonly summary: string;
  readonly recurringAmountMinor?: number | null;
  readonly cadenceDays?: number | null;
  readonly termsRevision?: string | null;
}[] {
  const { cadenceDays, taxIncluded, termsRevision = null, renewalSchedule: schedule } = input;
  const groups = groupedRenewalItems(input);
  const interval = cadenceDays ?? 30;
  const phased = schedule?.changesAfterSecond;
  const exclusiveTaxNote = taxIncluded === false
    ? (locale === 'pl' ? ' plus należny podatek przy odnowieniu' : ' plus applicable tax at renewal')
    : '';
  return [
    ...(groups ? [{
      kind: 'initial',
      summary: taxIncluded === false ? (locale === 'pl'
        ? 'Dziś płacisz raz za wspólną dostawę i wszystkie produkty z podatkiem. Potem każda subskrypcja odnawia się i jest wysyłana osobno do anulowania.'
        : 'Pay once today including tax for a combined shipment. Each subscription then renews automatically and ships separately until canceled.')
        : locale === 'pl'
        ? 'Dziś płacisz raz za wszystkie produkty i wspólną dostawę. Potem każda subskrypcja odnawia się automatycznie do anulowania. Płatności i dostawy są osobne. Ceny zawierają ewentualny podatek.'
        : 'Pay once today for a combined shipment. Each subscription then renews automatically and ships separately until canceled. Prices include any tax.',
    }, ...groups.map(group => {
      const shipping = formatAmount(toDisplayAmount(group.shippingMinor, input.currency), { locale });
      return {
        kind: 'renewal', cadenceDays: group.cadenceDays, recurringAmountMinor: group.totalMinor, termsRevision: schedule!.revision,
        summary: locale === 'pl'
          ? `${group.products} co ${group.cadenceDays} dni od płatności. Razem z dostawą (${shipping})${exclusiveTaxNote}`
          : `${group.products} every ${group.cadenceDays} days from payment. Total including shipping (${shipping})${exclusiveTaxNote}`,
      };
    })] : [{
      kind: 'renewal',
      summary: phased ? (locale === 'pl'
        ? `Drugie obciążenie po ${interval} dniach od płatności.`
        : `Second charge ${interval} days after payment.`) : locale === 'pl'
        ? `Odnawia się automatycznie co ${interval} dni do czasu anulowania${exclusiveTaxNote}.`
        : `Renews automatically every ${interval} days until cancelled${exclusiveTaxNote}.`,
      recurringAmountMinor,
      cadenceDays: interval,
      ...(schedule ? { termsRevision: schedule.revision } : termsRevision !== null ? { termsRevision } : {}),
    }]),
    ...(phased ? [{
      kind: 'regular', recurringAmountMinor: schedule.regularTotalMinor, cadenceDays: schedule.regularCadenceDays,
      summary: locale === 'pl'
        ? `Trzecie obciążenie po kolejnych ${interval} dniach, następnie co ${schedule.regularCadenceDays} dni do anulowania.`
        : `Third charge after another ${interval} days, then every ${schedule.regularCadenceDays} days until cancelled.`,
    }] : []),
    {
      kind: 'cancellation',
      summary: locale === 'pl'
        ? 'Anuluj lub zmień termin przed odcięciem kolejnego cyklu w panelu konta.'
        : 'Cancel or adjust before the upcoming cycle cutoff in your account.',
    },
    {
      kind: 'returns',
      summary: locale === 'pl'
        ? 'Zwroty obsługiwane są zgodnie z regulaminem sklepu po doręczeniu przesyłki.'
        : 'Returns are handled per store terms after order delivery.',
    },
  ];
}

/** Projects host-calculated offer totals into a validated browser `QuoteView`. */
export function projectStarterQuoteView(input: QuoteViewProjectionInput): QuoteView {
  const locale: DisclosureLocale = input.locale === 'pl' ? 'pl' : 'en';
  const recurringTotalMinor = input.mode === 'subscription'
    ? input.renewalSchedule?.nextTotalMinor ?? (typeof input.secondTotalMinor === 'number'
      ? input.secondTotalMinor
      : input.taxIncluded === false
        ? Math.max(0, input.subtotalMinor - input.discountMinor) + input.shippingMinor
        : input.totalMinor)
    : null;
  const termsRevision = input.termsRevision ?? null;
  return projectQuoteView({
    mode: input.mode,
    currency: input.currency,
    totalMinor: input.totalMinor,
    deliveryMinor: input.shippingMinor,
    recurringTotalMinor,
    fullyLoadedTotalMinor: input.totalMinor,
    cadenceDays: input.cadenceDays,
    validUntil: input.validUntil ?? null,
    acceptance: input.quoteAcceptance ?? null,
    termsRevision,
    notAcceptableReason: input.notAcceptableReason ?? null,
    disclosures: input.mode === 'subscription'
      ? subscriptionDisclosures(input, recurringTotalMinor, locale)
      : [],
    derivedAmountsMinor: {
      subtotal: input.subtotalMinor,
      discount: input.discountMinor,
      modeDiscount: input.modeDiscountMinor,
      ...(typeof input.taxMinor === 'number' ? { tax: input.taxMinor } : {}),
    },
    breakdown: [
      ...input.lines.map(line => ({
        kind: 'merchandise',
        label: line.label ?? `${line.sku} × ${line.quantity}` + (!line.mode ? ''
          : line.mode === 'one_time' ? (locale === 'pl' ? ' · tylko dziś' : ' · today only')
            : input.renewalSchedule?.groups ? (locale === 'pl' ? ' · subskrypcja' : ' · subscription')
              : (locale === 'pl' ? ' · w każdej paczce' : ' · every delivery')),
        amountMinor: line.lineMinor,
      })),
      ...(input.shippingMinor > 0 ? [{ kind: 'shipping', label: locale === 'pl' ? 'Dostawa' : 'Shipping', amountMinor: input.shippingMinor }] : []),
      ...(typeof input.taxMinor === 'number' ? [{ kind: 'tax', label: locale === 'pl' ? 'Podatek' : 'Tax', amountMinor: input.taxMinor }] : []),
    ],
  });
}
