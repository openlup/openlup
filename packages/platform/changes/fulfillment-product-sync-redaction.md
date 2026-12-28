---
kind: feature
audience: npm
---

- `@openlup/platform/fulfillment` adds `redactSkuRefs: true` to
  `runFulfillmentProductSyncWorker`. Enable it before logging push or pull
  results to set each failure's `skuRef` and `code` to `null` and its `reason`
  to `product_sync_operation_failed`. This prevents provider fields from
  echoing a SKU. The default keeps existing diagnostics. Use an opaque
  `syncRunId` since the worker returns that caller-supplied value unchanged.
