---
kind: fix
audience: npm
---

A renewal whose payment was taken, but whose run ended before the provider's reference was saved, now closes by itself. The first signed success that names the payment intent saves the reference and applies the result in one transaction. Before, the store answered 200 and lost the event. The provider, the account, the amount and the currency must match, and the intent must have exactly one payment attempt without a reference. If the purchase fixed a provider account, the adapter must report that account for the event. Every other event keeps its earlier result. No path charges again.

- An event that an earlier release accepted without effect, or a refusal of a payment without a saved reference, has no effect of its own. `createPostgresProviderRenewalSettle` asks the provider about the payment that it names.
- If a fault stops the transaction, nothing is saved, the store answers 503, and the provider sends the event again.
- Pass `accountScope` of your adapter in the binding's `paymentRail.adapter`. Without it, an event that names an account saves no lost reference.

No migration is needed. The new members are optional. A payment rail that you wrote yourself keeps its earlier behaviour until its `controlFor(executor)` also returns `ingestPaymentEvent`.
