---
kind: feature
audience: npm
---

Add the experimental exports `createFixtureBindings`, `storefrontFixtureStates`
and `StorefrontFixtureState` on the testing subpath
`@openlup/platform/storefront/testing`. Scripted transports cover create replay,
status, payment decline and retry, pending settlement, activation pending and
synthetic provider actions.
Each session isolates subjects and uses an injected clock and identifier seed.
The state catalogue records permanent ids, reach and reusable obligations,
including consent, quote changes, tax review and handoff resumption. Hosts still
own routing, session admission, catalogue data, prices and provider parity.

The starter's fixture proof and state-list commands first ship in the 1.6.0
starter. If you use an older starter, including 1.5.1, upgrade the starter first.
