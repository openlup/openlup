# Changelog

Notable changes to this public-source workspace package are recorded here.
“Unreleased” means no npm version carries the change yet; immutable OpenLup
source previews may already ship some changes, and their release notes say
which. Stable APIs follow SemVer from 1.0.0; experimental symbols and test-support
subpaths retain their declared limits. This file keeps the current release and the two previous ones;
earlier releases are recorded verbatim in `CHANGELOG-HISTORY.md`
in the source repository.

## [Unreleased]

## [1.27.0]

- Publishable on the npm `latest` dist-tag as `1.27.0`, from tag
  `openlup-core-v1.27.0`.

- New stores use a type-only entry for the checked store brief.

Migration: Upgrade the starter and Platform together. Existing stores can keep their imports. The upgrade preserves `owned/store.config.ts`, `owned/brief-store.ts` and `owned/brief.ts`. If a file still matches the previous template, you can replace it with its new counterpart. For a customized store, keep your settings and change only the `StoreBrief` type import to `@openlup/platform/lifecycle/contracts` if you want the smaller entry. For a generated `owned/brief.ts`, keep the file and let the next explicit `./lifecycle up --brief <file>` write the import. Existing startup checks still refuse changes to stored brief fields. No new startup refusal or installed policy update is required.

- Import `MAX_CADENCE_DAYS` from `@openlup/core/subscription/limits` to check a cadence without loading the subscription engine.

Migration: Existing imports from `@openlup/core/subscription` keep working. Switch browser code to the smaller entry after upgrading Core. The accepted range is unchanged.

- Use `@openlup/core/catalog/identifiers` for catalogue identifier validation without loading quantity or subscription logic.

Migration: Existing `@openlup/core/catalog` imports keep working. Browser code can use the smaller entry after upgrading Core. The accepted formats stay the same.

- Catalog quantity types are available without catalog operations.

Migration: Existing imports from `@openlup/core/catalog` keep working. For types alone, use `import type` from experimental `@openlup/core/catalog/quantities`. Keep conversions and validation on the original path.

- Browser clients can read the payment intent, payment attempt, customer payment failure, subscription lifecycle, stored subscription, subscription cycle and customer fulfillment status lists from `@openlup/core/commerce-status`. The lists do not determine which transitions are allowed.

Migration: The existing payment, subscription and fulfillment exports keep working. Upgrade Core and Platform together before using the smaller entry. The accepted values and payment retry rules stay the same.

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
