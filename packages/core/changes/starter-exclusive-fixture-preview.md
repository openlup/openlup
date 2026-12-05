- Start the Neutral Store with `--data-mode fixture` and a tax-exclusive profile
  to preview `checkout.tax_added`. Builder, cart and checkout show the quoted tax
  and payable amount. Card forms show the order's retained amounts on reload and
  retry. The preview uses a fictional 7.5 percent rate with no database or tax
  provider setup.

Migration: Run the packaged starter upgrade plan and apply steps. Apply replaces
pristine managed fixture host, quote, checkout, state-sheet and operation-map
files. If a managed file such as `shared/operation-types.ts` has local edits,
save them separately, restore the predecessor bytes, rerun plan and apply, then
reconcile your changes with the upgraded files. Keep the owned client, catalogue
and proof routes. Startup refuses an incomplete managed upgrade until apply
finishes. For `checkout.tax_added`, select an exclusive configuration listed in
the proof file and supply its one-time selection entry. An inclusive configuration
can use another fixture state. If your customized `checkoutSummary` renames or
restructures the total row, put `data-quote-payable` on the element that renders
`quote.totalMinor`. Keep the labelled tax and the quoted total visible at both
state-sheet widths, 320 and 1280 pixels. Restart with `--data-mode fixture` and recheck
the cart, checkout and state sheet. No installed policy change is required.
