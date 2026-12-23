---
kind: fix
audience: npm
---

A renewal whose payment was taken, but whose run ended before the provider's reference was saved, now closes by itself. The first signed success or failure event that names the payment intent saves the reference and applies the result. Before, the store answered 200 and lost the event. The provider, the account, the amount and the currency must match, and the intent must have exactly one payment attempt without a reference. Every other event keeps its earlier result. No path charges again.

- An event that an earlier release accepted without effect stays without effect.
- A refusal that arrives while the renewal run still works gets 503, and the provider sends it again. The new reason name is `subscription_renewal_run_active`.
- A refusal of a renewal payment gets 503 while the signed success of the same payment is stored and not applied yet. The new reason name is `subscription_renewal_success_pending`.
- Pass `accountScope` of your adapter in the binding's `paymentRail.adapter`. Without it, an event that names an account saves no lost reference.

No migration is needed. The new members are optional. A payment rail that you wrote yourself keeps its earlier behaviour until it has `inTransaction`.
