import { projectQuoteView, type QuoteDisclosureKind, type QuoteNotAcceptableReason, type QuoteView } from '@openlup/platform/storefront';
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
  readonly cadenceDays: number | null;
  readonly lines: readonly { readonly sku: string; readonly quantity: number; readonly lineMinor: number; readonly label?: string }[];
  readonly validUntil?: string | null;
  readonly quoteAcceptance?: string | null;
  readonly termsRevision?: string | null;
  readonly notAcceptableReason?: QuoteNotAcceptableReason | null;
}

function subscriptionDisclosures(
  cadenceDays: number | null,
  recurringAmountMinor: number | null,
  termsRevision: string | null,
  locale: DisclosureLocale,
  taxIncluded: boolean | undefined,
): readonly {
  readonly kind: QuoteDisclosureKind;
  readonly summary: string;
  readonly recurringAmountMinor?: number | null;
  readonly cadenceDays?: number | null;
  readonly termsRevision?: string | null;
}[] {
  const interval = cadenceDays ?? 30;
  const exclusiveTaxNote = taxIncluded === false
    ? (locale === 'pl' ? ' plus należny podatek przy odnowieniu' : ' plus applicable tax at renewal')
    : '';
  return [
    {
      kind: 'renewal',
      summary: locale === 'pl'
        ? `Odnawia się automatycznie co ${interval} dni do czasu anulowania${exclusiveTaxNote}.`
        : `Renews automatically every ${interval} days until cancelled${exclusiveTaxNote}.`,
      recurringAmountMinor,
      cadenceDays: interval,
      ...(termsRevision !== null ? { termsRevision } : {}),
    },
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
    ? (typeof input.secondTotalMinor === 'number'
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
      ? subscriptionDisclosures(input.cadenceDays, recurringTotalMinor, termsRevision, locale, input.taxIncluded)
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
        label: line.label ?? `${line.sku} × ${line.quantity}`,
        amountMinor: line.lineMinor,
      })),
      ...(input.shippingMinor > 0 ? [{ kind: 'shipping', label: locale === 'pl' ? 'Dostawa' : 'Shipping', amountMinor: input.shippingMinor }] : []),
      ...(typeof input.taxMinor === 'number' ? [{ kind: 'tax', label: locale === 'pl' ? 'Podatek' : 'Tax', amountMinor: input.taxMinor }] : []),
    ],
  });
}
