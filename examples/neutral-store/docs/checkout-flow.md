# Use the checkout flow

Status: current starter guidance for stable 1.x. It applies to an application
whose starter holds `shared/checkout-browser.ts`.

The managed pages and the scaffolded checkout, payment status and recovery
blocks run on one starter checkout flow. A view renders the flow's snapshot and
calls its methods. The flow builds the quote acceptance, expected total and
command keys, and decides which payment actions the buyer may take.

## Wire the flow

Import the flow from [`shared/checkout-browser.ts`](../shared/checkout-browser.ts)
in one wiring module that passes only the shared transport. Views import the
flow from that module and never send an operation themselves. The scaffold's
`bindings.ts` is that module.

```ts
import { act } from '@starter/shared/transport';
import { createBrowserCheckoutFlow, type BrowserCheckoutFlowOptions } from '@starter/shared/checkout-browser';

export const createCheckoutFlow = (options: Omit<BrowserCheckoutFlowOptions, 'transport'>) =>
  createBrowserCheckoutFlow({ ...options, transport: act });
```

Call `captureCompletionEntry()` from `shared/checkout-browser.ts` at bootstrap,
before anything renders. It moves a completion link token or the account
handoff fragment into the document's credential store and scrubs the address.
The fragment keeps the credential in the browser; the host never receives it
in a request address.

## Run one flow per surface

Create one flow for each mounted checkout or payment-status surface. Call
`begin()` after the first render, render `getSnapshot()` on each `subscribe`
notification and call `dispose()` when the surface unmounts or is replaced.
The types are exported from [`shared/checkout-flow.ts`](../shared/checkout-flow.ts).

To migrate a view that called `act('checkout.create', …)`, record the buyer's
input with `updateReview`, then call `placeOrder()`.

While required details are missing, pass `{ refresh: false, complete: false }` to
`updateReview`. No price is read. When the address differs from the one that was
priced, the separate tax leaves the total and the review becomes an estimate.

- When the review amount and any disclosure are on screen, call
  `markReviewPresented(review.revision)`. Pass the terms checkbox to
  `setConsent(review.revision, checked)`. Enable the order control only while
  `review.canPlaceOrder` is true, or while `review.kind` is `refresh_required`.
  In that state the reviewed total expired or a create was refused for a
  refresh, and `placeOrder()` reads a fresh review of the same details instead
  of creating an order. A changed total clears assent, so the buyer accepts the
  fresh review before any create.
- A tick given while a new quote is read for changed buyer details stays only
  when that quote returns the shown terms. `review.clears` increases whenever
  assent is withdrawn.
- A view that keeps a cart passes `onPaid(cart)` to the flow. It is called with
  the cart the order was placed from when this tab reads that order as paid.
  Empty the cart only if it still holds that selection (`sameCart` in
  [`shared/cart-draft.ts`](../shared/cart-draft.ts)). The cart stays when the
  answer that created the order never reached the tab, when payment is read only
  in another tab, or when a resume or start-over choice reads it, because the
  page then offers another purchase.
- For a card view, pass the card's `recordReturn` to `attachPaymentElement`
  from `@openlup/platform/storefront` unchanged. Show the card's frozen
  `amount` and `tax`, never a current quote.
- Send payment actions with `performPaymentAction`. Sandbox outcome controls
  appear only when the flow offers them.
- On a provider rail, a `redirect` payment view carries the provider's
  `destination`. Link it as the buyer's continuation with the
  `continue_payment` anchor. The flow shows a destination only from a reply
  that names this order and its attempt. It refuses an unbound reply, and a
  reply whose address is not an absolute `https:` or `http:` address, with
  `starter_recovery_unavailable`.
- Open links between your client's own checkout and completion routes in the
  same document. The purchase credential lives in the document's memory when
  tab storage refuses writes, and it never travels in an address. The scaffold's
  `main.tsx` does this for its routes.
- Where the host's answer admits the sandbox rail, the flow ignores a provider
  address. The view offers the sandbox payment under `continue_payment`
  instead, and the flow reads the payment again after it.

## Refused authority

A recovery, order or payment reply that names an order or lineage the request
did not authorize shows `starter_recovery_unavailable`, and the flow keeps
nothing from that reply. This includes a recovery payment answer that does not
name the inspected original order and a new latest order.
