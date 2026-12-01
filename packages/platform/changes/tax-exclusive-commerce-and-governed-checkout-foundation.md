---
kind: feature
---

- Added native-only PostgreSQL migrations enabling `openlup_catalog_publication` execution grants on the v2 catalogue price writer (`catalog_price_setup_apply_v2`, `catalog_publication_lock_effective_base_price_v2`), additive `tax_minor` and `tax_calculation_id` columns on `commerce_orders`, `tax_transactions` and `subscription_terms_acceptances` tables with `SECURITY DEFINER` RPCs, basis-aware (`tax_inclusive` / `tax_exclusive`) order draft, derived subscription pricing, renewal preparation, and paid-fact alignment, and opened native governed checkout for active published SKUs.

Migration: Apply the ordered native PostgreSQL migrations (`20261129160025_catalog_price_setup_v2_execute_grant.sql`, `20261129160026_commerce_orders_tax_columns.sql`, and `20261129160027_us_commerce_e2e_m1_m2_m3_foundation.sql`). Existing `tax_inclusive` installations default `tax_minor` to `0` and require no application or configuration changes.
