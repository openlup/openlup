---
kind: feature
---

- `@openlup/platform/pricing` and `@openlup/platform/pricing/contracts` add experimental version 2 basis-aware catalog base price setup contracts, schemas, handler (`createCatalogPriceSetupHandlerV2`), and PostgreSQL store (`createPostgresCatalogPriceSetupV2Store`) supporting both `net`/`tax_exclusive` and `gross`/`tax_inclusive` price lists while leaving version 1 gross-only APIs unchanged.
- `@openlup/platform/commerce`, `@openlup/platform/commerce/server`, and `@openlup/platform/commerce/server/native-checkout` add optional `taxMinor` / `taxLabel` support for paid-order emails and accept tax-exclusive `commerce.v0` quote envelopes with `taxIncluded: false` and `taxCalculationId`.
- `@openlup/platform/invoicing` extends `LOCAL_DOCUMENT_SQL` in `createPostgresInvoiceStore` to include a `sales tax` position when an order persists `tax_minor > 0`.

Migration: None. All additions are backwards-compatible with existing tax-inclusive callers.
