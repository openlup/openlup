---
kind: feature
audience: npm
---

- Opt into `multiParcel` on `runCarrierTrackingSweep` with the complete `trackingNumbers` for one carrier. Map each returned number to a distinct replacement in `replacements`. Include timestamped return evidence. The sweep records one arrival at the latest delivery only when every active parcel arrived. Never wire this callback to operator replacement confirmation.
- Use `buildIdempotencyKey` to retain existing delivery keys. With a stable listing order, pass `offset` and persist `nextOffset`. Optional `budgetMs` bounds reads and stops new work. Started writes still finish. Set `maxConsecutiveErrors` to stop on repeated lookup errors. `onSilent` reports unknown tracking with no checkpoints for check-in only.
