---
kind: fix
audience: npm
---

A renewal whose payment was taken, but whose run ended before the provider's reference was saved, now closes by itself. The first signed success or failure event that names the payment intent saves the reference and applies the result. Before, the store answered 200 and lost the event. The provider, the amount and the currency must match, and the intent must have exactly one payment attempt without a reference. Every other event keeps its earlier result. No path charges again.

- When the provider sends an event again that an earlier release accepted without effect, the renewal binding reads the payment at the provider and applies that result. The adapter needs readback for it.
- A refusal that arrives while the renewal run still works gets 503, and the provider sends it again. The new reason name is `subscription_renewal_run_active`.
- `createPostgresProviderRenewalBinding` returns `recordProviderPayment` for a payment that an operator found at the provider. The provider's readback gives the result. It refuses by name and keeps the operator, time, reason, reference and result in `payment_provider_reconciliation_runs`.
- A recovery read of `@openlup/platform/payments/stripe` refuses a payment that names another local intent. Return `metadata` from `retrievePaymentIntent` to use this check. Return `latest_charge_created` too, because this readback has no other time for the result. Without it the operator's record stays `pending`.

Migration: Calls to `handoffRefusal` and to `createPostgresProviderRenewalBinding` stay the same, because `handoffRefusal` now asks for less. If you write your own `PostgresProviderRenewalBinding`, for example in a test, add the new method:

```ts
// before
const binding: PostgresProviderRenewalBinding = { rail, paymentRails, lifecycle, retryPayments, composeWebhook };
// after
const binding: PostgresProviderRenewalBinding = { rail, paymentRails, lifecycle, retryPayments, composeWebhook, recordProviderPayment };
```
