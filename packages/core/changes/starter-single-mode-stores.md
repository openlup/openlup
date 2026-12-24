---
kind: fix
audience: npm
---
A starter store that sells only subscriptions, or only one-time purchases, now
starts its fixture preview, and its fixture and PostgreSQL storefront proofs use
only carts the store can sell. A store that sells only subscriptions runs every
scenario on its subscription cart. A store that sells only one-time purchases
leaves out the subscription scenarios, and the proof report names them.

The managed `browser/fixture-mode.spec.ts` now runs its detailed scenarios on the
demonstration store, so your products and prices no longer change their result.
It still opens every fixture address and reads a quote for both purchase modes in
your own store. Where your store does not sell a mode, it expects the documented
refusal. We ran this file in created stores that sell both modes, only
subscriptions, and only one-time purchases. The default selection links list only the
purchase modes the store sells, and use several products when the minimum order
is larger than one cart line allows. The cart that
the fixture preview restores after an empty or unsellable selection now also
reaches that minimum.

A store with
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
