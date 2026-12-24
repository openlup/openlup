---
kind: feature
audience: npm
---
`StorefrontReadinessObservation` in `@openlup/core/readiness` has a new optional
field, `purchaseModes`. It names the purchase modes that each configuration
sells. A configuration that sells only subscriptions then proves its usable
quote as `consent_required`. Without the field, nothing changes.
