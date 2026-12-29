---
kind: fix
audience: npm
---

Preserve `1.23.0` brief-store `owned/` files (`owned/brief.ts`, `owned/brief-store.ts`, `owned/store.config.ts`, `owned/settings-host.ts`) across upgrades without overwriting store-owned edits. Existing `1.23.0` briefs continue to typecheck, reapply, and enforce unbound external provider refusals automatically in both full-starter and thin-skeleton (`_managed/`) layouts.

Migration: optional when staying on existing `1.23.0` brief fields. If you later adopt newer brief fields (`offer.leadingMode: "subscription"`, per-product `oneTime: false`, `tax.mode: "us_exclusive_test_table"`, custom `returns`, or `operator.email`), update `storeFromBrief()` in `owned/brief-store.ts` (full starter) or the merged `storeFromBrief()` / `store.config.ts` configuration in `owned/store.config.ts` alongside `owned/policies.ts` and root `owned/brief.ts` (thin skeleton) to project them onto `StoreConfig`. To manage policies directly in PostgreSQL with `openlup settings apply`, set `policyAuthority: 'database'` in `owned/store.config.ts` and (in full-starter layouts) forward `policyAuthority: resolvePolicyAuthority(config)` from `owned/settings-host.ts`.
