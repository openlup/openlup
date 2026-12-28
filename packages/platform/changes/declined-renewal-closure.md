- Add optional `readbackPort.closeDeclinedRenewal` for one failed test card payment in USD. The adapter in `@openlup/platform/payments/stripe` checks the saved method and failed charge before cancellation and confirms zero collected afterward.

Migration: Existing clients need no change. To use the optional operation, supply verified `renewal` facts on the recovery read and recheck permission in `stillAuthorized`. Missing facts leave the payment for reconciliation. This does not enable automatic collection.
