---
kind: feature
audience: npm
---
Use `openlup verify --app ./verification-input.ts --checkout checkout.json --json`
to check an example purchase against matching package versions, installed capabilities, observed
bindings and matching storefront proofs. Existing calls without a selection
keep their previous verification scope. Pass the same checkout goal and trusted
observations to `evaluateStorefrontPublishGate` to require its complete proof set.

An opt-in `schemaVersion: 2` checkout goal verifies a local sandbox selection
with keyed one-time and subscription lines. It requires a matching host
observation, buyer review and PostgreSQL evidence. A mixed order also needs
two settled renewals matching the recurring subset. Install the additive
purchase selection migration before enabling the sample. Existing v1 orders
retain their original interpretation and replay.

When reporting an accepted checkout selection, include the configuration,
lines and any selected cadence. A generic acceptance flag cannot confirm a
different cart. One-time verification checks host acceptance and the required
flows. It does not certify settlement of that exact cart.

Migration: Existing 1.x v1 checkouts remain compatible without changes; stores enabling v2 mixed-order or purchase-selection flows must apply `20261207140011_checkout_purchase_selection.sql` first.
