---
kind: action_required
---

Legacy destination and fulfillment contact reads refuse orders with a retained destination binding. Subscription shipping edits can still update future deliveries and replay the recorded edit. A current parcel with a retained binding keeps its address and dispatch revision.

Migration: Apply the current native migration catalogue before serving legacy destination, OMS or shipment requests. Route `commerce_destination_unavailable`, `commerce_destination_registration_unavailable`, `fulfillment_contact_not_recorded` and `native_fulfillment_destination_unavailable` for orders with a retained binding to the authorized retained order or shipment workflow. Handle `fulfillment_contact_erased` by withholding erased contact. Use READ COMMITTED for guarded legacy writes. Pure reads keep the host's isolation level. For a subscription shipping edit that skips the current parcel, show the future-only result and retain the recorded receipt for replay.
