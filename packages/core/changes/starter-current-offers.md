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

- A product page asks the quote for each purchase mode of the product that it
  shows. It publishes the price that the quote charges a new buyer.
- The link opens the smallest cart that the quote accepts, on the default plan or
  else on another plan of the product.
- An offer is left out when the quote refuses it, for example after an operator
  stops new subscriptions or when an introductory offer is outside its dates.
- `InStock` means that checkout can reserve the linked quantity.
- When the stock cannot be read, the page keeps its price and publishes no offer.
  When the quote of one purchase mode cannot be read, only that offer is left out.
  The host log then says `starter_dependency_unavailable: storefront.catalogue, offers`.
- The catalogue of a tax-exclusive store keeps its configured prices.

Migration: run `./lifecycle upgrade --to <version>`, then `./lifecycle up`. No
database step is required. Three changes are in the
store's own `owned/client/src`, so an existing store adds them itself;
`templates/owned-client/unit/src` shows them:

- In `storefront-views.tsx`, the main button on the home and catalogue pages takes
  its link from `purchaseHref` in `@starter/shared/cart-draft`.
- In `storefront-views.tsx`, the product page disables its button when every offer
  is `OutOfStock`.
- In `main.tsx`, a product link loads the page from the host, which reads the
  stock at that moment.

Check your own code if it reads `availability` from `offersBySku`. Only a product
page publishes offers, and only those of the product that it shows. Every other
offer in the page state, such as those on the home and catalogue pages, keeps its
price and link and has no `availability`, although the type `ProductOfferFacts`
promises one.

On those other pages the configuration decides which plan an offer shows. A
product that has only another plan than the one its introductory offer continues
on has no subscription entry there, also after an operator ended that offer. A
client that still opens a product without loading its page then shows no
subscription price; the change to `main.tsx` above avoids that.
