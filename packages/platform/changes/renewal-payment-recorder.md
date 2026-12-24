---
kind: feature
audience: npm
---

`createPostgresProviderRenewalPaymentRecorder` records a renewal payment that an operator found at the provider. It reads the payment once and applies a success through the same path as the provider's event. It never charges. When the provider has the money and the store cannot settle it, the recorder changes nothing and refuses with `payment_not_recordable`. An automatic retry can then still charge, so pause the subscription first.

A payment adapter proves which order a payment belongs to with the new optional `intentRef` of its readback. Without it the recorder refuses with `provider_payment_unproven`. The packaged card adapter reports it when its client has the new optional `retrievePaymentIntentForRecovery`. That method also gives the time of the charge, so a later renewal run can settle a payment whose event never came.

No migration is needed, and the new members are optional.
