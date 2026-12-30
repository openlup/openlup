---
kind: feature
audience: npm
---
Add an optional `tax` field to `OmsPricingSummary` and `omsPricingSummarySchema`, add an optional `tax_included` discriminator to `OrderMoneyHeaderRow` and `OmsOrderRow`, populate `pricingSummary.tax` for positive-tax exclusive orders (`tax_included: false`), and reconcile tax-exclusive order totals in `deriveOrderMoney` while keeping tax-inclusive validation fail-closed.
