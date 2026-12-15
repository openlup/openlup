---
kind: fix
audience: npm
---
Harden commerce restore, bundle subscription editing, group price-list resolution,
delivery-alignment precedence, and rolling-upgrade order history reads:

- Guard `createPostgresPackageEditor` and `createPostgresSizedEditor` against
  editing subscriptions backed by a `bundle_template`, mapping
  `subscription_edit_bundle_not_allowed` to HTTP 409 conflict in both preview
  and apply phases.
- Fall through to `catalog_facts_v1` in `resolveNativePurchasePriceList` for
  v1 groups inside mixed v1/v2 multi-interval orders.
- Rank `manual_review` ahead of `protected` in `readDeliveryAlignment` so a
  protected sibling never masks a manual-review case on shared multi-group parcels.
- Guard `public.payment_order_refunds` in `createPostgresCustomerOrderHistoryReadStore`
  against SQL `42883` during rolling upgrades.
- Filter misconfigured choice bundles in `listCheckoutBundles`, validate
  `editWindowHours` and warn on unresolved group price lists in
  `nativePurchaseGroups`, group `readEffectiveBundles` feed rows by bundle ID,
  and document `bundlePricing[].priceReference` input-shape semantics.

Migration: None required.
