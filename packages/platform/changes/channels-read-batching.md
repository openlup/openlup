---
kind: fix
---

- `@openlup/platform/channels/server` batches listing offer-ref lookups and deduplicates historical bundle reads in `createManagedChannelPurchasedContextRead().contexts`, and reads order reservations and order items once per order in `createChannelExposureReservationRail` with `Map`-indexed lookups instead of per-line reads, preserving ordering, validation, and error semantics.

Migration: No action required; no public API or schema changes.
