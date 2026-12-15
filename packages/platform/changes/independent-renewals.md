---
kind: feature
audience: npm
---
Use `activateNativePurchaseGroups` from `@openlup/platform/subscriptions` for
native sandbox orders with several renewal intervals. The first payment,
consent and delivery are shared. Retry registered groups by order ID with
`resumeNativePurchaseGroups`. Existing single-plan integrations keep their
activation function.

Use `orderPurchaseLines` from `@openlup/platform/account-support` to read
the accepted lines from order metadata. For independent renewals,
`AccountOrderSummary.purchaseLines` includes the original `cadenceDays` on
each subscription line. One-time lines and single-plan orders omit it.

Migration: Apply `20261207140014_subscription_purchase_groups.sql`,
`20261207140015_group_delivery_alignment.sql` and
`20261207140016_group_destinations.sql` in order before upgrading readers
and workers, even with new sales disabled. Upgrade every renewal worker
before offering independent intervals. Keep the new readers and workers
when disabling new sales. A simulated group refund only records evidence
in the sandbox.
