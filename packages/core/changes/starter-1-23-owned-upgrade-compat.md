---
kind: fix
audience: npm
---

Preserve `1.23.0` brief-store `owned/` files (`owned/brief.ts`, `owned/brief-store.ts`, `owned/store.config.ts`, `owned/settings-host.ts`) across upgrades without overwriting store-owned edits. Existing `1.23.0` briefs continue to typecheck, reapply, and enforce unbound external provider refusals automatically.

Migration: optional when staying on existing `1.23.0` brief fields. If you later adopt newer brief fields (`offer.leadingMode: "subscription"`, per-product `oneTime: false`, `tax.mode: "us_exclusive_test_table"`, or custom `returns`), update `storeFromBrief()` in `owned/brief-store.ts` to project them onto `StoreConfig`. To manage policies directly in PostgreSQL with `openlup settings apply`, set `policyAuthority: 'database'` in `owned/store.config.ts` and forward `policyAuthority: resolvePolicyAuthority(config)` from `owned/settings-host.ts`.
