---
kind: fix
audience: npm
---

A renewal whose payment was taken, but whose run ended before the provider's reference was saved, now closes by itself. The first signed success or failure event that names the payment intent saves the reference and applies the result. Before, the store answered 200 and lost the event. The provider, the amount and the currency must match, and the intent must have exactly one payment attempt without a reference. Every other event keeps its earlier result. No path charges again.

- An event that an earlier release accepted without effect stays without effect. Record such a payment with `recordProviderPayment`.
- A refusal that arrives while the renewal run still works gets 503, and the provider sends it again. The new reason name is `subscription_renewal_run_active`.
- `createPostgresProviderRenewalBinding` also returns `recordProviderPayment` (type `ProviderRenewalPaymentRecorder`) for a payment that an operator found at the provider. The provider's readback gives the result, and it must return the store's payment intent as `intentRef`. The method refuses by name and keeps the operator, time, reason, reference and result in `payment_provider_reconciliation_runs`.
- A recovery read of `@openlup/platform/payments/stripe` refuses a payment that names another local intent. Return `metadata` from `retrievePaymentIntent`; without it the operator's record gets `provider_payment_unproven`.
- A renewal run now uses the time of the provider's charge when its readback has no other time. Return `latest_charge_created` from `retrievePaymentIntent`. Without it such a renewal stays open.

No migration is needed. The new members are optional, and `PostgresProviderRenewalBinding` is unchanged. A payment rail that you wrote yourself keeps its earlier behaviour until it has `inTransaction`.
