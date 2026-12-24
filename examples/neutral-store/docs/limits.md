# Starter limits

Status: current starter navigation for stable 1.x.

Read the installed guide at
`node_modules/@openlup/core/docs/guide/reference/limits.md`, or the
[current source guide](https://github.com/openlup/openlup/blob/main/packages/core/docs/guide/reference/limits.md).
It owns session/security limits, shipment projections, purchase bounds and named
refusals. The [operation catalogue](../shared/limits.ts) supplies the exact
localized explanations used by action results and the limits page.

Buyer pages do not show the limit panels or their inert buttons. Open the limits
page to try them. A demo store can set `demoDiagnostics: true` in
`owned/store.config.ts` to show them on the buyer pages too.

Use the [starter verification recipe](proof.md) for current checks and the
[application README](../README.md) for installation and composition.

The [complete previous limits record](https://github.com/openlup/openlup/blob/main/docs/platform/history/neutral-store-limits-2026-11-13.md)
retains dated evidence and earlier composition checkpoints. It is not the current
limits contract.

## Published catalogue and quote

Published products display a title or localized short name and an optional
local image. Long descriptions, product details and pack contents display as
empty copy.

A published SKU needs one-time selling enabled and a positive one-time price
in the configured market currency and tax basis to appear. The starter excludes
a SKU without one-time selling and reports `starter_catalogue_one_time_required`.
Ordinary product cards show the one-time amount in either cart mode.
[Virtual bundle cards](customization.md#offer-a-virtual-bundle) list the
components or selectable slots. Review the price and purchase mode in the cart.
The cart and configurator use the server quote for the selected mode.
The subscription offer must also admit the SKU, quantity and cadence.
The quote refuses a cart whose products cost less than
`quote.acquisition.minimumProductPayableMinor`. A product page then offers the
smallest quantity that reaches this amount, or nothing if the store's limits
allow none.

The native storefront and strict quote share a ceiling of 500 active sellable
SKUs. Seeded catalogue and synthetic editor rows consume that capacity.
Active sellable SKUs in other offers count too. If the storefront refuses with
`starter_catalogue_page_limit`, reduce active sellable SKUs through the
catalogue workflow, then reread and quote the same SKU. Retry a moved head from
the first page. For an invalid cursor, verify the installed reader before retrying.

Use a publication schema distinct from `quote.document.schemaId`. If an active
publication collides with the application schema, withdraw the colliding product
through the governed catalogue commands, then repeat the original quote. If a
published document fails identity, canonical encoding or digest verification,
restore the admitted revision from a verified backup and repeat that quote.

The native demonstration supports eligible one-time purchases of published
SKUs. A changed price requires a new review. Remove withdrawn items from
the cart before checking out. A quote marked `tax_calculated_at_address`
lets the buyer enter an address and review the total with tax before ordering.
`offer.validate` gives that estimate until the request holds the street
(`line1`), city, state and postal code. A state alone gives no tax.
See the [published catalogue limits](https://github.com/openlup/openlup/blob/main/packages/core/docs/guide/reference/limits.md#published-starter-catalogue-limits)
for the scope of each demonstration.

## Reviewed checkout total

Each fresh checkout in either purchase mode must send the reviewed
`expectedTotal` from `offer.validate`. Use a nonnegative safe integer in
minor units and its uppercase three-letter currency. For
`starter_expected_total_required` or `starter_quote_price_changed`, refresh
the review and confirm the displayed price before placing the order again.
If refresh fails, submit again to retry the review with your current details,
then reconfirm once the price renders.

Keep the command key after a definitive total refusal and reconfirm under it:
the refusal created no order, and a create under the same key cannot create a
second one. A page that retires the key accepts that an earlier create still in
flight under the old key can place a second order. An uncertain retry keeps the
exact payload and command key.

Once checkout admits an attempt, a refusal still counts toward the attempt
limit. This includes a price change detected by the draft writer.

In a store that adds tax at checkout and has its own client from
`templates/owned-client`, the checkout can show the total with the tax of the
earlier address while its form is incomplete. No order is placed at that total:
Place order reads the price for the current address, and the buyer confirms it.

## Stock and US postal codes before the order

An installed host names each product that is short in the `stock` list of an
`offer.validate` answer: `sku`, the `wanted` units over all cart lines, and the
units `available` to a new buyer. The price and its acceptance stay the same. An
answer without `stock` means that nothing is known to be short.

A new `checkout.create` for more units than are left answers `quantity_invalid`
and creates no order. Each issue has the code `insufficient_stock`, the SKU in
`subject` and the first cart line of that product in `path`. Lower the quantity,
review the price again and send it under the same command key. A repeat of an
order that already exists returns that order. A cart with a box answers
`purchase_mode_unavailable` at the price step instead.

A product that the catalogue no longer sells in the wanted purchase mode answers
`purchase_mode_unavailable` with the issue code `product_not_sold`, its SKU in
`subject` and its cart line in `path`, or `cart.lines` for a part of a box. A product that is no longer sold at all
answers `unknown_sku` with the same issue. A store that adds tax at checkout may
still answer without the product.

If the stock cannot be read within a second, the price has no `stock` list and
checkout continues to the reservation. Two buyers can still race for the last
unit. The one who loses gets `starter_purchase_unavailable`.

A store whose market country is `US` accepts a postal code of five digits, or of
nine with an optional hyphen. Other codes answer `starter_input_invalid` with the
issue path `postalCode`. Checkout does not compare the code with the state.

One requester can send `offer.validate` 40 times `purchase.attemptLimits.maxPerRequester`,
and at least 1,200 times, in one window. In a store that adds tax at checkout, calls
with a complete address can reach the tax service. They have their own count: four
times `maxPerRequester`, and at least 60. When a call exceeds its limit, `fix` says
in how many minutes the next one is accepted.
