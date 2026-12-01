---
kind: action_required
audience: npm
---

- Removed the unpublished experimental `createOrderDraftReceiptsPrivacyContributor` export from `@openlup/platform/identity` alongside the unpublished post-`1.4.0` order draft receipt, money-v2 child guard, renewal occurrence, governed draft origin marker, and tax ledger storage migrations.

Migration: Remove any references to `createOrderDraftReceiptsPrivacyContributor` and the `"order-draft-receipts"` contributor ID from custom native privacy compositions; use the supported native privacy contributors in `@openlup/platform/identity`. Published `1.4.0` database schemas are unaffected.
