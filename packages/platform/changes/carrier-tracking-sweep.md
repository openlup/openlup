---
kind: feature
audience: npm
---

- Added `runCarrierTrackingSweep`, `buildCarrierTrackingDeliveredIdempotencyKey`, `parseTimezoneExplicitIsoTimestamp`, and sweep defaults/contracts to `@openlup/platform/shipping` (`packages/platform/src/shipping/carrierTrackingSweep.ts`) to poll undelivered parcels via `CarrierTrackingPort` in bounded oldest/stalest-first batches with deterministic arrival idempotency keys and strict refusal of non-delivered statuses or missing/invalid `deliveredAtIso` timestamps.
