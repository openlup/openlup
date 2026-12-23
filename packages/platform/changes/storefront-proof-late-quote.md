---
kind: fix
audience: npm
---
The storefront proof looks once more for a skipped consent on the page before
checkout, when the checkout action is visible. Before, a quote that arrived
late could bring the consent after the proof had stopped looking, and the proof
then failed with a missing `email` field.
