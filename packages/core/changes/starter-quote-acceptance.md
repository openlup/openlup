---
kind: fix
audience: npm
---
The starter checkout records a quote acceptance only when the purchase needs
one and the host verified it. In a store with tax-inclusive prices,
`checkout.create` ignores `quoteAcceptance` on a purchase that needs none, also
when the request is repeated.

Migration: No action is required. Update the starter host. Existing orders stay
unchanged.
