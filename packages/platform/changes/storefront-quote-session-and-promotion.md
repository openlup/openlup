---
kind: feature
---

- Promoted `createPurchaseContinuation`, `isLateCreatePending`, `checkPendingResume`, `decidePendingResume`, `applyPendingResume`, and their public bindings and decision types on `@openlup/platform/storefront` from `@experimental` to stable.
- Added `@experimental` `DisplayAmount` (`toDisplayAmount`, `displayAmountSchema`, `formatAmount`, `toReportingNumber`), `QuoteView` (`quoteViewSchema`, `projectQuoteView`, `QuoteDisclosure`, `QuoteDisclosureKind`, `QuoteNotAcceptableReason`), and `createQuoteSession` (`QuoteSession`, `QuoteSessionBindings`, `QuoteSessionSnapshot`) on `@openlup/platform/storefront`.
- Added pre-checkout non-payment outcome classification and zero-create-budget judgement (including `outcome_failed:unexpected_attempt` in `RUN_FAULTS`) in `@openlup/platform/storefront/testing`.

Migration: None; additive exports, non-payment outcome classification, and experimental-to-stable promotion on `@openlup/platform/storefront` and `@openlup/platform/storefront/testing` require no SQL migration or consumer import changes.
