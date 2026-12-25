---
kind: action_required
audience: npm
---
### Check purchase stock before settling a late capture

- Native PostgreSQL retains a verified capture for manual review when the purchase no longer has stock coverage. An elapsed hold awaiting cleanup can still settle when every line fits.

Migration: Apply the native migration catalogue before accepting payment results. Previously an elapsed hold could commit after another buyer reserved the stock, or a payment could settle after cleanup removed the hold. Use READ COMMITTED for purchase settlement. Direct settlement refuses an uncovered purchase with `commerce_settlement_purchase_stock_review`. Check `captureReviewRequired` on provider attempts and reconcile the original payment before any new charge or shipment. Review previously paid orders against their reservations separately. This migration does not rewrite them.
