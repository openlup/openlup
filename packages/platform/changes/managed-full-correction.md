---
kind: fix
audience: npm
---

- Managed installations should stop correction workers, apply
  `20261227140019_managed_full_correction.sql` and use the matching recovery
  adapter before resuming. Cancellation and refund now share one full
  correction. Reconcile earlier duplicates, partial corrections and uncertain
  provider results with finance. Do not create a replacement on a lookup miss.
