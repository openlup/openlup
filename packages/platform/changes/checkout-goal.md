---
kind: feature
audience: npm
---
Use `openlup verify --app ./verification-input.ts --checkout checkout.json --json`
to check an example purchase against the installed capabilities, observed
bindings and matching storefront proofs. Existing calls without a selection
keep their previous verification scope. Pass the same checkout goal and trusted
observations to `evaluateStorefrontPublishGate` to require its complete proof set.

An opt-in `schemaVersion: 2` checkout goal verifies a local sandbox selection
with keyed one-time and subscription lines. It requires a matching host
observation, buyer review and PostgreSQL evidence. A mixed order also needs
two settled renewals matching the recurring subset. Install the additive
purchase selection migration before enabling the sample. Existing v1 orders
retain their original interpretation and replay.
