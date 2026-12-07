---
kind: feature
audience: npm
---

### Per-product and per-SKU tax class overrides on governed catalogue publications

Governed catalogue drafts (`schemaVersion: 4`) and governed publication manifests (`schemaVersion: 3`) now accept an optional nullable `taxClass` on `product` and an optional nullable `taxClassOverride` on each SKU. `catalog_publication_tax_assignments` resolves the effective tax class in deterministic precedence order (`sku.taxClassOverride`, then `product.taxClass`, then the product type's `taxClass` default), and publication issuance validates every explicit non-null tax class against active entries in `catalog_tax_classes` while refusing unknown or retired classes (`catalog_publication_tax_class_unavailable`).

Migration: `catalog.CatalogPublishedProduct`, `catalog.CatalogPublishedProductV3`, `catalog.CatalogPublishedSku`, and `catalog.CatalogPublishedSkuV3` add optional `taxClass?: string | null` / `taxClassOverride?: string | null` fields; apply `db/platform/migrations/20261206194000_catalog_sku_product_tax_class_override.sql` (additive `CREATE OR REPLACE FUNCTION` only) before issuing governed drafts or publications carrying explicit tax-class overrides.
