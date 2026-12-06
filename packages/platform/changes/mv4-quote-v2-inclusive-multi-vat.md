---
kind: feature
audience: npm
---

### Inclusive multi-VAT class rates on composed quotes

`DbBackedCommerceQuotePortV2Deps` accepts an optional `publishedTaxClasses`
resolver on tax-inclusive installations and pins optional ascending
`fiscal.classRates` into `pin.composition.fiscal`, `evidence.classRates`, and
the `fiscal-profile` `policyRevision` digest via `tax_calculation_check_domain_v1`
and `tax_calculation_terminal_v1`. Single-rate fiscal pins that omit `classRates`
keep byte-identical hashes and payloads.

Migration: Existing callers of `createDbBackedCommerceQuotePortV2` and single-rate
`readFiscal` bindings continue working without changes. To enable per-SKU VAT
classes on inclusive composed quotes, provide `publishedTaxClasses` on
`DbBackedCommerceQuotePortV2Deps`, return sorted ascending `classRates` entries
from `readFiscal`, and apply the additive platform SQL migration
`20261206150000_tax_calculation_inclusive_class_rates.sql`.
