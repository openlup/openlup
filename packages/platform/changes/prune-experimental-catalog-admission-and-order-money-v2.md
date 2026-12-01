---
kind: action_required
audience: npm
---

- Removed unused experimental catalogue admission and order money v2 exports from `@openlup/platform`: `createPostgresCatalogAdmission` (`@openlup/platform/catalog`), `CatalogAdmissionInput` and `CatalogAdmissionPort` (`@openlup/platform/catalog` and `@openlup/platform/catalog/contracts`), `buildCatalogOwnerQuote` and `withCatalogAdmissionFence` (`@openlup/platform/catalog/testing`), and `OrderMoneyV2` and `PaidOrderMoneyV2` (`@openlup/platform/commerce` and `@openlup/platform/commerce/contracts`).

Migration: Remove imports of these retired experimental symbols; use the current experimental quote money contracts (`CommerceQuoteMoneyV2` from `@openlup/platform/pricing` or `@openlup/platform/pricing/contracts`, and `CommerceMoneyBodyV2` from `@openlup/core/pricing`) and `@openlup/platform/commerce/server` (`catalogAdmissionRefusal`) instead. No database schema or migration changes are required.
