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

Migration: run `./lifecycle upgrade`. No data changes. Three changes are in the
store's own `owned/client/src`, so an existing store adds them itself;
`templates/owned-client/unit/src` shows them:

- In `storefront-views.tsx`, the main button on the home and catalogue pages takes
  its link from `purchaseHref` in `@starter/shared/cart-draft`.
- In `storefront-views.tsx`, the product page disables its button when every offer
  is `OutOfStock`.
- In `main.tsx`, a product link loads the page from the host, which reads the
  stock at that moment.

Check your own code if it reads `availability` from `offersBySku`. An offer that
the page does not publish now has no `availability` there, although the type
`ProductOfferFacts` promises one. A product page publishes the offers of its own
product, the home and catalogue pages those of the listed products, and the
returns and terms pages none. The other offers keep their price and link.
