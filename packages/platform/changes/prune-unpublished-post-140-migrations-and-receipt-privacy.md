---
kind: action_required
audience: npm
---

- Removed the unpublished experimental `createOrderDraftReceiptsPrivacyContributor` export from `@openlup/platform/identity` and the unpublished post-`1.4.0` governed origin cutover migration-runner hook (`assertGovernedOriginCutoverAuthority`, `CutoverAuthorityVerifier`, and the `verifyCutoverAuthority` parameter of `createBoundPostgresMigrationRunner` in `@openlup/platform/migrations`) alongside the unpublished post-`1.4.0` order draft receipt, money-v2 child guard, renewal occurrence, governed draft origin marker, and tax ledger storage migrations.
- Reverted `createDestinationDocumentPrivacyContributor` obligations to the `1.4.0` set so receipts do not attest order-money snapshot or delivery-bucket redaction without the pruned `20261129160002_order_money_v2_child_guards.sql` migration.

Migration: Remove any references to `createOrderDraftReceiptsPrivacyContributor`, the `"order-draft-receipts"` contributor ID, `assertGovernedOriginCutoverAuthority`, `CutoverAuthorityVerifier`, and the fourth `verifyCutoverAuthority` argument to `createBoundPostgresMigrationRunner`; use the supported native privacy contributors in `@openlup/platform/identity` and migration runner APIs in `@openlup/platform/migrations`. Published `1.4.0` database schemas are unaffected.
