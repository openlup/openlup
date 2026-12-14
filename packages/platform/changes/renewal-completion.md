---
kind: feature
audience: npm
---
Hosts can supply `beforeRenewalCompletion` to `activateNativePurchaseWithRenewal`
to record acceptance against the actual subscription before the renewal
attachment completes. Keep the write idempotent. A retry can repeat it when
the first acknowledgement was lost.

Use the optional `initialPurchaseIssue` check on `createNativeSubscriptionBinding`
to defer a fresh charge while the original purchase is under review. Return a
safe reason code or `null`. Keep reconciliation available for prepared attempts.
