---
kind: feature
audience: npm
---

`createPostgresProviderRenewalSettle` ends the renewal payments that have no final result. Run its `settlePayments` in the renewal job, before the retries. It reads every known payment of such a renewal with the adapter's `readbackPort`, finds a payment without a saved reference with the new optional `findPayments`, and records what the provider says. It starts no charge. Only the provider's complete list proves that a payment was never received.

- A refusal has the same effects as a refusal by event, and a payment that the provider reports as paid replaces a recorded refusal.
- If the adapter has `createRefund` and `findRefund`, a second collected payment of a renewal goes back once. A refund that ended as failed is sent again, once a day for 30 days. The subscription events `subscription.renewal_payment_review` and `subscription.renewal_payment_returned` record it.
- A payment is a second one only with a proof: the provider's replies to two charges named two payments, or the provider's list has both. The review event then holds its names as `proved`, and `payment_order_refund_balance` no longer counts its refund or dispute as evidence about the order. Without a proof the store returns no money, and the review event has no `proved`: show it to a person. Every refund or dispute event is ingested as before.
- A refund or dispute event of a renewal that ended unpaid is acknowledged and changes nothing. Before, it got 503 each time.
- With `heldAt` it records answers only and returns no money.

`createPostgresProviderRenewalPaymentRecorder` records one payment that a person names. It reads the payment once, applies a success through the same path as the provider's event and never charges.

A payment adapter proves which order a payment belongs to with the new optional `intentRef` of its readback. A refused refund with the new optional `alreadyRefunded` ends the return of a payment that a person returned at the provider. The packaged card adapter reports the order when its client has the new optional `retrievePaymentIntentForRecovery`, which also gives the time of the charge, and lists payments when its client has the new optional `listCustomerPaymentIntents`. The packaged bank adapter has no list and no refund.

After a payment that nobody could find for 72 hours (`provider_payment_unconfirmed`), only the customer's confirmation charges again. A renewal with a `net_fixed` price has no confirmation, so it stays open instead, and `settlePayments` counts it as `open`. Every refusal that the provider states follows the retry rule of its event.

Migration: apply `20261219231840_renewal_payment_settles.sql`. It adds two functions, replaces `subscription_retry_decision` and `payment_order_refund_balance`, and changes no stored row. The new members of the adapter contract are optional.
