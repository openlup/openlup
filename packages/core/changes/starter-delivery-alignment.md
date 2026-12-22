---
kind: feature
audience: npm
---
The native starter can require automatic delivery alignment before admitting
a new subscription or mixed cart. One-time purchases and existing order
continuations keep their behavior.

Migration: No change is required to keep existing behavior. The managed upgrade
preserves `owned/settings-host.ts`. For settings discovery, replace a pristine
copy with the new starter copy or merge the `purchase.deliveryAlignment` entry
into a customized copy. In `owned/store.config.ts`, omit the field or add
`deliveryAlignment: 'auto_align'` under `purchase`. Other values cause
`starter_purchase_configuration_invalid`. Run the starter settings check for
your configuration and restart.

Quotes and checkout only read database policy. On existing databases, verify renewal admission,
review outstanding obligations and confirm the operator selected `auto_align`
in the correct database. Other modes and missing control rows cause
`purchase_mode_unavailable` on new recurring quotes and checkout.
