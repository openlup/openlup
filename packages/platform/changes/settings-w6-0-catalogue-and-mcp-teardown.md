---
kind: fix
---

- Refresh stale `cap` reasons (`shipping.addressRegions`,
  `subscriptions.customPauseDurations`, `pricing.salesChannels`), add
  `market.minimumProductPayableMinor` (`COMMERCE_MIN_PRODUCT_PAYABLE_MINOR`) to
  the packaged settings catalogue, add a built-in connected `show` reader and
  validator for `subscriber_winback_policy`, and harden `openlup settings mcp`
  subprocess teardown so detached `settings-mcp-tool` process groups are
  reaped on `SIGINT`, `SIGTERM`, EOF, or stdout overflow.
