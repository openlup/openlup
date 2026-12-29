---
kind: fix
audience: npm
---

Make `StoreBrief.offer`, `StoreBriefProduct.oneTime`, and `StoreBriefProduct.permittedPurchaseModes` optional in `@openlup/platform/lifecycle` so `owned/brief.ts` files written on `1.23.0` continue to typecheck cleanly across upgrades while `checkStoreBrief()` still emits all three normalized fields at runtime. Also guard `openlup settings apply` pre-connection when an older starter `owned/settings-host.ts` omits `policyAuthority`, checking sibling `owned/store.config.ts` and defaulting to `"repo"` without changing independent non-starter hosts.
