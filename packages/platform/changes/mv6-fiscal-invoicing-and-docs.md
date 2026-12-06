---
kind: feature
audience: npm
---

### Opt-in tax-inclusive EU/VAT invoice projection and mixed-VAT documentation

`postgresInvoiceStore` now supports `localDocumentTaxMode: "captured_inclusive_vat"` and exports `projectPostgresTaxInclusiveInvoicePositions` so tax-inclusive stores can project paid single-rate and mixed-VAT orders (including allocated order discounts and pro-rata split delivery buckets) into persisted `accounting_document_positions` rows carrying real per-rate `tax_rate_bps` and zero-drift canonical metadata for `mapCanonicalIssueLines`. The default `localDocumentTaxMode` (`"none"`) leaves the existing zero-tax `LOCAL_DOCUMENT_SQL` path byte-identical. Updated `pricing.mixedTaxRates` in the settings catalogue and `quote-prices.md` to document opt-in mixed-VAT composition (`allowMixedVatRates`, `resolveLineTaxProfile`, `mixedVatOrderDiscounts`, top-level `publishedTaxClasses`, and `readFiscal` `classRates` pinning).

Migration: Additive exports (`projectPostgresTaxInclusiveInvoicePositions` and its TypeScript interfaces) on `@openlup/platform/invoicing` and optional `localDocumentTaxMode?: "none" | "captured_inclusive_vat"` on `createPostgresInvoiceStore` / `createPostgresBillingInvoiceStore` require no SQL schema migration and preserve default `localDocumentTaxMode` (`"none"`) behavior unless explicitly enabled.
