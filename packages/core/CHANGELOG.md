# Changelog

Notable changes to this public-source workspace package are recorded here.
“Unreleased” means no npm version carries the change yet; immutable OpenLup
source previews may already ship some changes, and their release notes say
which. Stable APIs follow SemVer from 1.0.0; experimental symbols and test-support
subpaths retain their declared limits. This file keeps the current release and the two previous ones;
earlier releases are recorded verbatim in `CHANGELOG-HISTORY.md`
in the source repository.

## [Unreleased]

## [1.25.0]

- Publishable on the npm `latest` dist-tag as `1.25.0`, from tag
  `openlup-core-v1.25.0`.

- The starter worker schedules sandbox invoice issuance when enabled and skips it when an external invoice provider is mounted.
- Operators can decide return stock without a custom binding when the store explicitly declares manual stock ownership. Provider-owned stock stays with the provider.
- The first manual parcel records delivery details for later replacements on eligible orders without an existing delivery selection. Confirm replacement delivery only after the customer receives it.

- Add an optional US tax-exclusive test renewal check to the starter job. Collection stays manual unless the owner supplies the exact test rail, exclusive collection policy and current fiscal evidence.

Migration: Apply the sale and dispatch forwards and update the worker, payment ingress and tax processor together before considering opt-in. For pristine starters use the candidate `owned/settings-host.ts` and `owned/renewal.config.ts`. For customized starters keep your files and copy the `renewal.usSaleRetry` entry from the candidate settings host. Omit `usSaleRetry` or set it to false in your renewal configuration. Verify the file value with `openlup settings --app ./owned/settings-host.ts show renewal.usSaleRetry --json`. No installed policy write is required. Existing startup refusals for invalid renewal settings and missing provider bindings still apply. A missing test owner, unsupported database or absent evidence leaves declined renewals manual. Never enable this during upgrade.

## [1.24.0]

- Publishable on the npm `latest` dist-tag as `1.24.0`, from tag
  `openlup-core-v1.24.0`.

Extend `StorefrontReadinessObservation` in `@openlup/core/readiness` with optional `providers` and `readinessMeta` fields so hosts can report requested vs effective providers, recurring work, target qualification, commercial profile exclusions, digest-bound proof metadata, and sellable stock observations.

Migration: no action required; all added fields on `StorefrontReadinessObservation` are optional.

Preserve `1.23.0` brief-store `owned/` files (`owned/brief.ts`, `owned/brief-store.ts`, `owned/store.config.ts`, `owned/settings-host.ts`) across upgrades without overwriting store-owned edits. Existing `1.23.0` briefs continue to typecheck, reapply, and enforce unbound external provider refusals automatically in both full-starter and thin-skeleton (`_managed/`) layouts.

For the full starter, keep your local files during managed apply. Before running the 1.24.0 suite or using the new defaults, compare each of `owned/acquisition-policy.ts` (US EIN), `owned/brief-store.ts` (purchase modes and tax) and `owned/store.config.ts` (briefs without demo supplements) against clean 1.23.0 and 1.24.0 starters. Take the new version only for unchanged defaults. For local edits, use 1.23.0 as the three-way merge base. Resolve all conflicts and review policy and theme changes before saving any file. Keep your brief and settings. Run the starter tests and typecheck after installing the new set.

Existing brief fields remain supported. If you adopt newer brief fields (`offer.leadingMode: "subscription"`, per-product `oneTime: false`, `tax.mode: "us_exclusive_test_table"`, custom `returns`, or `operator.email`), update `storeFromBrief()` in `owned/brief-store.ts` (full starter) or the merged `storeFromBrief()` / `store.config.ts` configuration in `owned/store.config.ts` alongside `owned/policies.ts` and root `owned/brief.ts` (thin skeleton) to project them onto `StoreConfig`. To manage policies directly in PostgreSQL with `openlup settings apply`, set `policyAuthority: 'database'` in `owned/store.config.ts` and (in full-starter layouts) forward `policyAuthority: resolvePolicyAuthority(config)` from `owned/settings-host.ts`.

### Starter application (examples/neutral-store)

Unify the managed `AGENTS.md` rules block across `@openlup/core`, the adopter kit, the starter template, and the thin skeleton extractor; add a one-page goal-to-command map (`docs/guide/start/goal-to-command-map.md`) and bundled store configuration skill (`skills/openlup-configure-store/SKILL.md`); emit `.mcp.json` on starter extraction with the three read-only MCP servers (`openlup-context`, `openlup-settings`, `openlup-recipe`); print the absolute target path when `extract.mjs` writes outside the working directory; and report unmounted `storeJobs` clearly in `openlup jobs doctor`.

## [1.23.0]

- Publishable on the npm `latest` dist-tag as `1.23.0`, from tag
  `openlup-core-v1.23.0`.

### Starter application (examples/neutral-store)

Before retrying a renewal, the starter now waits if a payment adapter reports that an earlier payment can still succeed, even when the attempt failed. It also waits if the adapter returns conflicting payment, order intent, account or amount details. The same checks apply to payments discovered just before the new charge.

The starter now requires `createOwnedFulfillmentRegistry()` in `owned/fulfillment-adapter.ts` to declare `stockAuthority: 'manual'` before `operator.stockCount` can write a count or call `public.inventory_confirm_stock_count` to reopen sales. When `owned/fulfillment-adapter.ts` is absent, leaves stock ownership unmarked, or declares `stockAuthority: 'provider'`, `operator.stockCount` refuses with `operator_stock_count_authority_required` and leaves `sale_ceiling` unchanged.

First-checkout stock seeding in `host/purchase-composition.ts` now acquires the per-SKU `starter-stock:<sku>` transaction lock and re-reads `public.fulfillment_stock_current` before writing `purchase.stock.quantities[sku]`. This corrects the earlier 1.18.0 upgrade note claim that the first-checkout overwrite had already been eliminated: before this fix, a racing first checkout could still overwrite a concurrent manual `0` count (including when `sale_ceiling` was `NULL`).

Migration: If an upgraded starter store uses manual operator stock counts and keeps an older or customized `owned/fulfillment-adapter.ts`, update `createOwnedFulfillmentRegistry()` to return `{ mode: 'sandbox', registry: null, stockAuthority: 'manual' }`. If an external warehouse sync owns stock, set `stockAuthority: 'provider'` and confirm counts through that sync instead.
