---
kind: feature
audience: npm
---
The starter can sell through a payment adapter that sends the buyer to the
provider's own page. The checkout links that page after the order, after a reload
and when the buyer resumes the order. Coming back proves nothing: the order
stays unpaid until the signed payment result arrives. Guests buy without an
extra step, subscriptions included. Only `https:` addresses without user
information are linked.

The checkout asks the adapter for a payment method it declares: `card`, then
`wallet`, then `bank-redirect` for one-time orders. An adapter without one of
these, or with a redirect but no readback, is refused with
`purchase_mode_unavailable` before an order exists.

For a first subscription payment the adapter creates the provider's customer from
`clientId`. The payment contract now says so.

If a payment certainly did not start, the order is now cancelled and its stock is
free, so the same buyer can order again at once.

Migration: No database step is required. `./lifecycle upgrade` delivers the
changed files. If your own checkout page draws the payment links, handle the new
`redirect` kind in `checkout.links.content`; a page that does not know it shows
no link.

Limitation: an adapter whose signed event names a different payment id than the
one it returned at the start is not supported.
