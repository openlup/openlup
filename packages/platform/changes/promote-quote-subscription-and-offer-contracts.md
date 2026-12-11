---
kind: feature
---

- Promote `@openlup/platform/storefront` display-amount (`DisplayAmount`, `toDisplayAmount`, `displayAmountSchema`, `formatAmount`, `formatDecimalAmount`, `toReportingNumber`), quote (`QuoteView`, `projectQuoteView`, `quoteViewSchema`, `QuoteDisclosure`, `QuoteDisclosureKind`, `QuoteNotAcceptableReason`, `createQuoteSession`, `QuoteSession`, `QuoteSessionBindings`, `QuoteSessionSnapshot`), and subscription action availability (`evaluateSubscriptionActionAvailability`, `subscriptionFactsSchema`, `SubscriptionFacts`, `SubscriptionActionPolicy`, `SubscriptionActionAvailability`, `SubscriptionLifecycleStatus`, `SubscriptionActionName`) exports, along with `productWithOffersLd` (`ProductOfferFacts`, `UnitPriceSpecificationLd`, `ProductOfferLd`) in `@openlup/platform/marketing`, from experimental to stable.

Migration: None required; existing imports and call sites remain source- and runtime-compatible.
