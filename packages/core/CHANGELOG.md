# Changelog

Notable changes to this public-source workspace package are recorded here.
“Unreleased” means no npm version carries the change yet; immutable OpenLup
source previews may already ship some changes, and their release notes say
which. Stable APIs follow SemVer from 1.0.0; experimental symbols and test-support
subpaths retain their declared limits. This file keeps the current release and the two previous ones;
earlier releases are recorded verbatim in `CHANGELOG-HISTORY.md`
in the source repository.

## [Unreleased]

## [1.26.0]

- Publishable on the npm `latest` dist-tag as `1.26.0`, from tag
  `openlup-core-v1.26.0`.

- Run one starter image with separate installer, web and worker roles on external PostgreSQL 16. The combined role stays the default. Configure trusted proxies, public origin and persistent storage for your host. External backup and restore support a webhook fence during recovery.
- Honor shipping fees and free delivery on US tax-exclusive quotes. Apply theme colors and expose unit prices in newly scaffolded clients. Wire staff invitations and revocation when the host uses direct PostgreSQL.
- Explain lockfile refresh after upgrade and the sandbox's initial decline. Retain failed browser runs in readiness checks, isolate scaffold tests and report suppressed codes in local capture mode.
- Keep the starter’s storefront HTTP trial opt-in. The normal host leaves it off. Use it only with a disposable local demo store and simulated payments.

Migration: Keep owned files. Plan and rehearse the upgrade before applying it, then run `./lifecycle upgrade --survival` to refresh the lockfile. Leave renewals disabled during the transition. Start separate services only after installing the database with a qualified administrator. Use a restricted login at runtime.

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
