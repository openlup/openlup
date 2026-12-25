---
kind: action_required
audience: npm
---
### Check renewal timing after an exchange

- A replacement can arrive after the original parcel already aligned a subscription. Automatic alignment now records a separate decision and ignores superseded parcels when calculating the latest arrival. The fulfillment read distinguishes an outstanding exchange from the earlier delivery.

Migration: Apply the native migration catalogue and update the fulfillment reader together. Existing modes remain unchanged. Review earlier exchanges against their recorded delivery and next renewal date. The migration does not recalculate past deliveries.
