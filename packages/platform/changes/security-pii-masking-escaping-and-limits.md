---
kind: fix
audience: npm
---

Harden `@openlup/platform` customer-read governance, operator removal, PostgREST filter escaping, email rendering, magic-link return paths, and quote limits:

- Fail closed in `createPostgresCustomerSupportJourneyPort` when machine-actor read auditing fails, and mask `email`, `phone`, `displayName`, and journey `addresses` when `isMachineActor` is true.
- Require `isMachineActor === false` in `runRemoveAdminUserUseCase` and `createRemoveAdminUserGateway.findAdminUser` (`RemoveAdminUserGateway.findAdminUser` now includes `isMachineActor: boolean`).
- Double-quote and escape search terms passed to `.or()` in `createSupabaseRiskAdminPort`.
- Strip ASCII and Unicode control characters from email subjects in `renderEmail`, and export `escapeEmailMarkdown` from `@openlup/platform/communications/contracts`.
- Reject nested `returnTo` query parameters in `normalizeMagicLinkReturnPath`.
- Cap total quote units at `500` and reject duplicate SKUs (after trim/case normalization) in `createCommerceQuoteSchemas`.
