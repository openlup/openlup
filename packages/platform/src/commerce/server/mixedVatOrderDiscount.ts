/**
 * Whether the native promoted order-draft writer would store this quote with
 * different money than the quote states.
 *
 * With an order discount, the writer rewrites the order items: it allocates the
 * discounted subtotal with its own tie-break and splits a line into rows of
 * whole unit prices. A mixed-VAT quote allocates the discount per source line
 * instead, so the stored item nets and the stored tax can disagree. Without an
 * order discount the writer keeps the quote lines, and a shipping discount never
 * reaches the items, so only this shape is refused, as
 * `mixed_vat_order_discount_unsupported`. Single-rate quotes keep their own path.
 */
export function isMixedVatOrderDiscount(quote: {
  taxIncluded: boolean;
  lines: readonly { tax: { vatRateBps: number } }[];
  discountTotalGross: { amountMinor: number };
}): boolean {
  return quote.taxIncluded === true
    && quote.discountTotalGross.amountMinor > 0
    && new Set(quote.lines.map((line) => line.tax.vatRateBps)).size > 1;
}
