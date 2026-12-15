---
kind: feature
audience: starter
---
### Save a selection across devices

The managed starter cart can compare, save and load a signed-in customer's
selection.

Migration: Existing installations stay local by default. To enable it, follow
“Save a cart across devices” in the starter customization guide. Install
the separate host table, supply `providerBindings.savedCartPool` and set
`offer.savedCartDays`. Upgrades preserve owned files. Copy the
`offer.savedCartDays` entry from a clean starter into your
settings host in the owned directory. Owned clients need their own comparison and
session handling. Set the value to zero to disable the feature. Payment
continuation still uses the original order.
