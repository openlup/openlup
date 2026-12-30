---
kind: feature
audience: npm
---
Add an optional `tax` field to `OmsPricingSummary` and `omsPricingSummarySchema`, populate it in `pricingSummaryForOrder` when order tax is positive, and accept tax-exclusive header totals in `deriveOrderMoney`.
