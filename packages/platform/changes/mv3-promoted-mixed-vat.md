---
kind: feature
audience: npm
---

### Order-total discounts on mixed-VAT quotes and order drafts

Mixed-VAT tax-inclusive quotes, order draft persistence, and order history
reads now accept order-level (`order_total`) promotion discounts alongside paid
or discounted shipping, allocating discounts proportionally by largest
remainder and coalescing split VAT order-item rows with zero minor-unit drift.
Line-scoped (`appliesTo: "line"`) discounts remain refused on mixed-VAT carts.

`createDbBackedCommerceQuotePort` allocates mixed-VAT `order_total` discounts
only when the host passes `mixedVatOrderDiscounts: "allocate"`. The default,
`"refuse"`, keeps the 1.6.0 refusal `mixed_vat_order_discount_unsupported`.

Migration: apply `20261206140001_promoted_mixed_vat_order_draft.sql`, or the
managed `20261206140000_managed_promoted_mixed_vat_orders.sql`, before passing
`mixedVatOrderDiscounts: "allocate"`. A host with its own order-draft writer
keeps the default until that writer stores the same allocation.
