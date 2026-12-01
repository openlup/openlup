---
kind: action_required
audience: npm
---

- Removed unused experimental catalogue admission and order money v2 exports from `@openlup/platform`: `createPostgresCatalogAdmission` (`@openlup/platform/catalog`), `CatalogAdmissionInput` and `CatalogAdmissionPort` (`@openlup/platform/catalog` and `@openlup/platform/catalog/contracts`), `buildCatalogOwnerQuote` and `withCatalogAdmissionFence` (`@openlup/platform/catalog/testing`), and `OrderMoneyV2` and `PaidOrderMoneyV2` (`@openlup/platform/commerce` and `@openlup/platform/commerce/contracts`).

Migration: Remove imports of these retired experimental symbols; use the supported `@openlup/platform/pricing` quote money contracts (`CommerceQuoteMoneyV2`, `CommerceMoneyBodyV2`) and `@openlup/platform/commerce/server` (`catalogAdmissionRefusal`) surfaces instead. No database schema or migration changes are required.
