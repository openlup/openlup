---
kind: fix
audience: npm
---

Make `StoreBrief.offer`, `StoreBriefProduct.oneTime`, and `StoreBriefProduct.permittedPurchaseModes` optional in `@openlup/platform/lifecycle` so `owned/brief.ts` files written on `1.23.0` continue to typecheck cleanly across upgrades while `checkStoreBrief()` still emits all three normalized fields at runtime. Also guard `openlup settings apply` pre-connection when an older starter `owned/settings-host.ts` omits `policyAuthority`, checking sibling `owned/store.config.ts` and defaulting to `"repo"` without changing independent non-starter hosts.

Migration: no action required for existing `1.23.0` stores or independent hosts. Consumers that read `brief.offer`, `product.oneTime`, or `product.permittedPurchaseModes` from a typed `StoreBrief` value outside `checkStoreBrief()` should guard optional access (for example `brief.offer?.leadingMode` and `product.oneTime ?? true`).
