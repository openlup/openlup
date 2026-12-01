---
kind: feature
---

- `@openlup/platform/subscriptions`: added additive dynamic tax snapshot fields and `withTax` support on `createNativeRenewalCodec` for `net_fixed` renewals, `RENEWAL_TAX_DEFERRAL_CAP_MS`, `isRenewalTaxQuoteExpired`, `isRenewalTaxDeferralCapExceeded`, optional `dynamicTax` hook on `createNativeSubscriptionBinding` and `runOneAutomaticSubscriptionRenewal`, non-terminal snapshot reuse, pending tax transaction registration on renewal preparation, and no-dunning terminal refusal handling for `net_fixed` renewals.

Migration: None. Existing callers require no code or schema changes.
