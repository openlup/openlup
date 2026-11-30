---
kind: fix
---

- `@openlup/platform/data`, `@openlup/platform/marketing/server/postgres`, and `@openlup/platform/commerce/server/native-checkout` pass the `discard` flag to `PoolClient.release(discard)` when a transaction `ROLLBACK` fails, preventing poisoned connections from returning to the pool.
- `@openlup/platform/commerce/server/native-checkout` orders promotion definition reads with `COLLATE "C"` and batches promotion lock acquisition into a single query in `COLLATE "C"` order to align lock ordering with SQL draft admission and avoid per-promotion lock round-trips.

Migration: No action required; no public API or schema changes.
