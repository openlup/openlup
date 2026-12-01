---
kind: feature
---

- `@openlup/platform/subscriptions`: added governed subscription offer policy guards (`assertGovernedSubscriptionOffer`, `assertSubscriptionDisclosure`, `assertActiveSubscriptionRepriceAllowed`, `GOVERNED_US_CADENCE_DAYS`, `MAX_SUBSCRIPTION_DISCLOSURE_BYTES`, `GovernedSubscriptionPolicyError`) and optional `pricingMode` on `RenewalRetainedTerms`.
- `@openlup/platform/payments`: added optional `afterProcessed` webhook hook on `createPostgresProviderPaymentRail`.

Migration: None. Existing callers require no code or schema changes.
