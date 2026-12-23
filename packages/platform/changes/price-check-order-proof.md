---
kind: fix
audience: npm
---
First prices, price changes and subscription price plans are blocked while a
store order from the last 24 hours cannot be verified. The check now recognises
more orders. All of them need tax-inclusive prices and complete, matching
payment records:

- one-time purchases made with purchase selection version 2 and paid through the
  sandbox, with or without a discount code
- new subscriptions paid through the sandbox, without a first-subscription
  offer, discount, box or purchase selection
- one-time purchases without a purchase selection, with one discount code, paid
  through the sandbox
- one-time purchases without a purchase selection, with or without a discount
  code, paid in a provider's test mode in one attempt and confirmed by a signed event from a
  qualified test account
- sandbox renewals on unchanged original terms without a discount, if the
  subscription started without a first-subscription offer. A renewal whose first
  retry succeeded is also recognised.
- settled partial or full refunds of a provider test payment, only for a
  purchase selection version 2 order with one line and no box or discount

Other orders can still block a price until they are more than 24 hours old, for
example:

- every order paid through a live provider. This check does not accept live
  payments.
- purchase selection version 2 orders paid in a provider's test mode and not
  refunded
- new subscriptions paid through a provider, also in test mode
- renewals that succeeded only on a later retry
- new subscriptions to a size for which you allowed subscriptions in the
  starter's product panel
- refunded orders outside the case above, disputes, unsettled reversals and
  orders with missing evidence

Migration: Apply these files in order, together with the updated checkout host:

- `20261219231817_one_time_selection_guard.sql`
- `20261219231818_direct_subscription_guard.sql`
- `20261219231819_provider_price_guard.sql`
- `20261219231820_renewal_price_guard.sql`
- `20261219231821_recovered_price_guard.sql`
- `20261219231822_refund_price_guard.sql`
- `20261219231823_promotion_review_guard.sql`

They replace check functions, and `20261219231819` and `20261219231820` also add
one function each. They change no order, price or table. Version 2 purchases,
direct subscriptions and orders with a discount code placed before the host
upgrade lack the evidence that the new checks read, so they can block a price for the same 24 hours. Do not edit
order history or issue another refund to clear a block. Compare the original
order and payment records, or wait and check again.
