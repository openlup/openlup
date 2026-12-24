---
kind: fix
audience: npm
---
A starter store now tells a buyer that a product is short, or that a US postal
code is impossible, before an order exists. Before, checkout accepted both. A
shortage left a cancelled order behind, and a wrong postal code an unpaid order.

- `offer.validate` adds `stock` when a product is short, with the units wanted
  and left. The price does not change.
- `checkout.create` refuses a new order for more units than are left with
  `quantity_invalid`. The issue names the cart line, the SKU and the units left.
- The quote and a new order name a product that is no longer sold in the wanted
  purchase mode. They answer `purchase_mode_unavailable`, where the quote answered
  `starter_quote_unavailable`. A product that is no longer sold at all is named with
  `unknown_sku`. A store that adds tax at checkout may still leave the name out.
- A store with the market country `US` accepts five digits, or nine with an
  optional hyphen. The quote and a new order refuse other codes with
  `starter_input_invalid`.
- The built-in checkout asks for a price with the buyer's details when the form is
  complete, not after each field. After that, each changed field asks again. A
  refused price request now says in how many minutes to try again.
- In a store that adds tax at checkout, price requests without a complete address
  no longer count against the small limit that protects the tax service. They
  have the larger limit of other stores. Before, a buyer who opened a few long
  product lists got no price in the cart or at checkout for up to three minutes.
- The built-in product page asks for the price at the smallest quantity that the
  store sells. Before, a store with a minimum product amount could show no price.
- In a store that adds tax at checkout, the main button and the offers in the
  page data use only a plan that the market permits. Before, the button could open a cart
  that the store refused.

Migration: run `./lifecycle upgrade`. No data changes. The checkout of an existing
store then refuses a short product and says how many are left. The built-in cart
and checkout also show the notice before that. A store with its own client in
`owned/client/src` adds the earlier notice itself;
`templates/owned-client/unit/src` shows it:

- In `cart.tsx`, `onAnswer` of `createStarterQuoteSession` gives the products
  that are short, and `shortageText` from `@starter/shared/cart-draft` the sentence
  next to the quantity.
- In `checkout.tsx`, the summary shows `quote.stock`, and an unavailable total
  shows `review.explanation`.

A client that adds up its own refusal texts gets three new issue codes:
`insufficient_stock`, `postal_code_invalid` and `product_not_sold`. An unpaid US order with an
impossible postal code from before the upgrade keeps its payment link, but the
form cannot send it again.
