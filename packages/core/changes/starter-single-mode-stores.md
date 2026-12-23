---
kind: fix
audience: npm
---
A starter store that sells only subscriptions, or only one-time purchases, now
starts its fixture preview and passes its tests and storefront proofs. A store
that sells only subscriptions runs every scenario on its subscription cart. A
store that sells only one-time purchases leaves out the subscription scenarios,
and the proof report names them. The default selection links list only the
purchase modes the store sells, and use several products when the minimum order
is larger than one cart line allows. The cart that
the fixture preview restores after an empty or unsellable selection now also
reaches that minimum. A store with
`purchase.deliveryAlignment` shows its configured products in the fixture preview;
before, every buyer page there was empty. When no cart of the configured products can
reach the minimum order, the fixture preview now refuses with
`starter_fixture_minimum_unreachable`. Before, it opened a store where every cart
was refused. Stores with `purchaseSelectionVersion: 2` or bundles are not
checked. The store itself starts as before.

Migration: If the fixture preview reports `starter_fixture_minimum_unreachable`,
lower `offer.minUnits` or the subscription minimum, raise `offer.maxUnits`, or
permit more products or quantities. Other stores need no action. In a store that
sells one purchase mode, you can remove the other mode from
`routes.selectionEntry` in `owned/storefront-proof.json`.
