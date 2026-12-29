---
kind: feature
audience: npm
---

- Configure custom validation messages through `BillingProfileTaxPolicy.errorCodes`.
  Set `rejectClientVerification` to reject client verification fields before
  writes. Existing callers retain the default sanitization behavior.
