---
kind: fix
audience: npm
---

Storefront scenario proofs now require each offered control to be actionable while the expected state is visible. The Playwright page handle checks offers without clicking. A custom page handle can supply the optional `observeOffers` method. Control findings retain state observations made inside the step even when they disappear before the settled verdict snapshot.
