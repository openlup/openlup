---
kind: feature
audience: npm
---

`createPostgresProviderRenewalSettle` ends the renewal payments that have no final result. Run its `settlePayments` in the renewal job, before the retries. It reads every known payment of such a renewal with the adapter's `readbackPort`, finds a payment without a saved reference with the new optional `findPayments`, and records what the provider says. It starts no charge. Only the provider's complete list proves that a payment was never received.

- A refusal has the same effects as a refusal by event, and a payment that the provider reports as paid replaces a recorded refusal.
- If the adapter has `createRefund` and `findRefund`, the second collected payment of a renewal goes back once. A refund that ended as failed is sent again, once a day for 30 days. The signed refund or dispute of such a payment is acknowledged and is no evidence about the order. The subscription events `subscription.renewal_payment_review`, `subscription.renewal_payment_event` and `subscription.renewal_payment_returned` record it.
- A signed refund or dispute that comes before the renewal has its result, or while the provider does not answer about an unknown name, gets 503, and the provider sends it again. The refund of the booked payment counts for the order, also when the event uses the payment's other name.
- With `heldAt` it records answers only and returns no money.

`createPostgresProviderRenewalPaymentRecorder` records one payment that a person names. It reads the payment once, applies a success through the same path as the provider's event and never charges.

A payment adapter proves which order a payment belongs to with the new optional `intentRef` of its readback, and `eventPaymentRef` when its events use another name for the payment. Without `eventPaymentRef`, an event with another name counts as another payment. A refused refund with the new optional `alreadyRefunded` ends the return of a payment that a person returned at the provider. The packaged card adapter reports the order when its client has the new optional `retrievePaymentIntentForRecovery`, which also gives the time of the charge, and lists payments when its client has the new optional `listCustomerPaymentIntents`. The packaged bank adapter reports both names from the transaction. It has no list and no refund.

Retries, payment links and card replacement now also cover renewals with `net_fixed` prices, with the amount and the tax of the order. After a payment that nobody could find for 72 hours (`provider_payment_unconfirmed`), only the customer's confirmation charges again. Every refusal that the provider states keeps its retry date.

Migration: apply `20261219231840_renewal_payment_settles.sql`. It adds two functions, changes four and changes no stored row. The new members of the adapter contract are optional.
