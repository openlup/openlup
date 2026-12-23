---
kind: fix
audience: npm
---
`evaluateStorefrontPublishGate`, `verifyApp` and the checkout goal can now admit
the storefront proof of a store that sells only subscriptions. In such a store a
usable quote is `consent_required`, never `quote_ready`, so three controls were
always refused. The new optional `purchaseModes` names what each configuration
sells. The gate takes the modes of its one configuration. The storefront
observation in `@openlup/core/readiness` takes them per configuration. Only a
configuration that sells nothing but subscriptions is judged by the subscription
form. Without the field, and for every other store, nothing changes.
