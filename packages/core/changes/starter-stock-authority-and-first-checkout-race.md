---
kind: action_required
audience: starter
---

The starter now requires `createOwnedFulfillmentRegistry()` in `owned/fulfillment-adapter.ts` to declare `stockAuthority: 'manual'` before `operator.stockCount` can write a count or call `public.inventory_confirm_stock_count` to reopen sales. When `owned/fulfillment-adapter.ts` is absent, leaves stock ownership unmarked, or declares `stockAuthority: 'provider'`, `operator.stockCount` refuses with `operator_stock_count_authority_required` and leaves `sale_ceiling` unchanged.

First-checkout stock seeding in `host/purchase-composition.ts` now acquires the per-SKU `starter-stock:<sku>` transaction lock and re-reads `public.fulfillment_stock_current` before writing `purchase.stock.quantities[sku]`. This corrects the earlier 1.18.0 upgrade note claim that the first-checkout overwrite had already been eliminated: before this fix, a racing first checkout could still overwrite a concurrent manual `0` count (including when `sale_ceiling` was `NULL`).

Migration: If an upgraded starter store uses manual operator stock counts and keeps an older or customized `owned/fulfillment-adapter.ts`, update `createOwnedFulfillmentRegistry()` to return `{ mode: 'sandbox', registry: null, stockAuthority: 'manual' }`. If an external warehouse sync owns stock, set `stockAuthority: 'provider'` and confirm counts through that sync instead.
