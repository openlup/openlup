---
kind: fix
---

- `@openlup/platform/migrations` re-qualifies installation authority inside the governed draft origin cutover forward, after its SQL returns and while its relation locks are held, before the ledger row is written. A failed check rolls the forward back. Qualified installations use the selected host declaration; legacy installations check the observed bootstrap and owner boundary.

Migration: None. Existing callers require no code or schema changes; the host must not run concurrent role, default-privilege or replication administration during the migration, as already required for the checkout grant.
