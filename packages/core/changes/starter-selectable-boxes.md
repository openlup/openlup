---
kind: feature
audience: npm
---
A separate tax-inclusive starter store can sell boxes whose contents buyers
choose. Administrators create a version, set its choices, limits and price,
preview it and activate it. Only one version of a box can be active, so withdraw
the current one first. Orders and subscriptions keep the version they bought.

Migration: Existing stores require no changes. To try it, copy
`templates/selectable-box.ts` to `owned/selectable-box.ts` in a new store before
its first installation and follow the instructions in that file. The profile
turns off the first-subscription offer.
