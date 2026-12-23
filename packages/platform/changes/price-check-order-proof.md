---
kind: fix
audience: npm
---
First prices, price changes and subscription price plans are blocked while a
store order from the last 24 hours cannot be verified. The check now recognises
more valid orders, so these no longer block a price by themselves:

- reviewed tax-inclusive one-time purchases made with purchase selection
  version 2
- new subscriptions without a welcome discount
- one-time test payments confirmed by a signed provider event
- paid tax-inclusive sandbox renewals, including a successful retry of the
  same debt
- settled partial or full refunds of a one-time test payment for one item

Disputes, unsettled reversals and orders with missing evidence still block.

Migration: Apply these files in order, together with the updated checkout host:

- `20261219231817_one_time_selection_guard.sql`
- `20261219231818_direct_subscription_guard.sql`
- `20261219231819_provider_price_guard.sql`
- `20261219231820_renewal_price_guard.sql`
- `20261219231821_recovered_price_guard.sql`
- `20261219231822_refund_price_guard.sql`

They replace check functions only and change no order, price or table. Version 2
purchases and direct subscriptions placed before the host upgrade lack the
evidence that the new checks read. They can block a price until they are more
than 24 hours old. Do not edit order history or issue another refund to clear a
block. Compare the original order and payment records, or wait and check again.
