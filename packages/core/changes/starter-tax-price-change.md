---
kind: fix
audience: npm
---
A starter store that adds tax at checkout now tells the buyer in the cart when the
price of a subscription changed. Before, the cart showed the new total without a
word. The buyer refreshes the quote once, reviews it and goes on to checkout. As
before, the order is refused when its total differs from the reviewed one.

`./lifecycle proof postgres --checkout` now passes `price_changed` and
`disclosures_and_consent` in such a store. Before, it asked for a renewal notice in
the cart, which the store can give only after the address. It still requires the
notice before the order. If one of its purchase checks in the cart stops it, the
output now names the check, or says that it was a check of the page.

Migration: run `./lifecycle upgrade`. No data changes. A store with its own client
in `owned/client/src` gets the new state too. While it is shown, an earlier
`cart.tsx` calls the estimate "Total" and leaves out that tax comes later. To keep
both, pass `taxPendingAddress` from `onAnswer` to `QuoteBreakdown`, as
`templates/owned-client/unit/src/cart.tsx` does.
