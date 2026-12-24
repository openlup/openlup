---
kind: fix
audience: npm
---

The adapter in `@openlup/platform/payments/stripe` now reads a payment before it cancels it and reads it again afterwards. `close` answers `failed` only for a payment that is cancelled with nothing collected. A payment that is already cancelled is not cancelled again, a lost reply to the cancellation is resolved by the second read, and a cancelled payment with a collected amount stays `unknown`. A client that returns no `amount_received` for a cancelled payment therefore gets `unknown`.

A `payment_intent.canceled` event no longer carries the refusal of an older decline of the same payment. Before, a cancellation could change the recorded reason of a declined renewal and stop its retry.

`createPostgresProviderPaymentRail` saves the account and the mode of the adapter with each payment attempt, as `providerAccount` in the request payload, if the adapter has an `accountScope`. A host can compare them before it cancels an earlier payment.

The first signed success of a renewal payment without a saved reference now also closes a retry, also when it names an earlier payment of the renewal. If the event arrives before the reply to the same payment, the payment stays booked once, and the run of a retry reports no failure. If the reply names another payment, the run refuses it and records `subscription.renewal_payment_review` for the subscription. `createPostgresProviderRenewalSettle` then asks the provider about that payment, and returns it when it is proven to be a second one.
