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
