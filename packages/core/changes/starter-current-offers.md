---
kind: fix
audience: npm
---
A starter store's product pages and their structured data now show what a new
buyer can buy at that moment, and the public `storefront.catalogue` action
returns the current price. Before, they kept the price and stock from `owned/store.config.ts` after an
operator changed the price or the goods ran out, and a link could open a cart
below the store's minimum order. The quote and the order already used the
current price.

- The price is the one that a new quote charges, for one-time purchases and
  subscriptions. A tax-exclusive store keeps its configured prices there.
- `InStock` means that checkout can reserve the linked quantity.
- The link holds the smallest quantity that checkout accepts.
- An offer is left out of the structured data when checkout would refuse it, or
  when its current price or stock is unknown.

Migration: run `./lifecycle upgrade`. No data changes. Two lines are in the
store's own `owned/client/src/storefront-views.tsx`, so an existing store adds them
itself; `templates/owned-client/unit/src/storefront-views.tsx` shows both. The
main button on the home and catalogue pages takes its link from `purchaseHref` in
`@starter/shared/cart-draft`, and the product page disables its button when every
offer is `OutOfStock`.
