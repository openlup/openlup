---
kind: feature
audience: npm
---
Use `resolveCheckoutBundles` from `@openlup/platform/catalog` to expand each
eligible box into priced physical positions. Retain the purchase keys and
allocations through order placement, reservation and renewal. Use
`createPostgresOrderRefunds` from `@openlup/platform/payments` to reserve
paid positions and reconcile verified provider events before posting tax
corrections.

Migration: Apply `20261207140012_checkout_bundles.sql` and
`20261207140013_order_refunds.sql` in order before deploying account and
operator readers, even with bundle sales disabled. Upgrade renewal workers
before enabling sales. Original SKU-only calls need no new options. For virtual boxes,
pass the expanded keyed lines and server-only `bundlePricing` to the quote
port. Preserve the original and expanded selections in the accepted snapshot.
Keep the optional `vatAllocation` field on a bundle quote so validators use
the same rounding as the invoice. The fixed composition feed excludes
choice offers. Use `listCheckoutBundles` to discover their groups and
pricing rules.
