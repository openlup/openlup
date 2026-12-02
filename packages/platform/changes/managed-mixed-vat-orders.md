- Managed storefront checkout accepts mixed VAT and allocates charged delivery across rates. Managed mixed-rate renewals accept zero order discount and omit all shipping totals.

Migration: Apply `supabase/migrations/20261202180000_managed_mixed_vat_orders.sql` on the managed Supabase chain before enabling the quote port's per-line tax resolver. Declare every profile the resolver can return in `supportedTaxProfiles`. See [Enable mixed VAT in managed checkout](../../core/docs/guide/upgrade/database-migrations.md#enable-mixed-vat-in-managed-checkout).
