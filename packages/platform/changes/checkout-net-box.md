The US test-card checkout can combine a virtual subscription box and a
one-time extra on one schedule. The catalogue accepts explicit net targets.
Existing callers keep gross pricing. One optional automatic fixed discount
can apply to a single loose unit with the configured SKU.

Migration: Apply `20261207140028_checkout_net_box.sql` and update the
starter host and renewal worker together. Follow the net pricing instructions
in [Sell a virtual bundle](../how-to/build/bundles.md#sell-a-virtual-bundle).
Use the same account and tax configuration for existing subscriptions.
Disable new box sales with `offer.bundleSales: false`. Keep the migration,
receipts and catalogue available for servicing. Live sales, coupon entry and
merchant-initiated refunds stay outside this test profile.
