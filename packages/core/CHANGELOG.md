# Changelog

Notable changes to this public-source workspace package are recorded here.
“Unreleased” means no npm version carries the change yet; immutable OpenLup
source previews may already ship some changes, and their release notes say
which. Stable APIs follow SemVer from 1.0.0; experimental symbols and test-support
subpaths retain their declared limits. This file keeps the current release and the two previous ones;
earlier releases are recorded verbatim in `CHANGELOG-HISTORY.md`
in the source repository.

## [Unreleased]

## [1.14.0]

- Publishable on the npm `latest` dist-tag as `1.14.0`, from tag
  `openlup-core-v1.14.0`.

Add the Background jobs how-to guide and generated Jobs catalogue in `@openlup/core` (`docs/guide/how-to/operate/background-jobs.md` and `jobs-catalogue.md`), covering domain builders, `composeStoreJobs`, `self_fenced` vs `outer_lease` ownership, `outbox-dispatch` `requiredEffects`, clock quantization, SQL readiness windows, and `openlup jobs` CLI discovery. Existing guides and templates keep their existing anchors while adding cross-links.

Run `openlup-context mcp --checkout-report checkout-report.json` to read the
requirements, limitations and findings from a checkout verification saved in
the application root. The
optional tool reads the snapshot once. Refresh it after changes. Existing MCP
clients keep their original tools unless the flag is supplied.

- Extend `@openlup/core/platform-runtime` additively with `@experimental` `PlatformJobClaim` runtime configuration metadata (`runtimeConfig`, `configRevision`, `overrideExpiresAt`) and `PlatformJobClaimOptions` (`overridePause`) on `JobLeasePort.claimJobRun` while leaving all existing 1.x signatures unchanged.

Document cross-device saved carts (`offer.savedCartDays` / `account.cart`) and opt-in independent renewal intervals (`offer.independentRenewals` / `renewalSchedule.groups`) in the reader guide, update single-plan mixed-cart prose, and expand `openlup-context` Polish/English search vocabulary for background jobs, renewal groups, and saved carts.

Migration: None required.

### Starter application (examples/neutral-store)

### Save a selection across devices

The managed starter cart can compare, save and load a signed-in customer's
selection.

Migration: Existing installations stay local by default. To enable it, follow
“Save a cart across devices” in the starter customization guide. Install
the separate host table, supply `providerBindings.savedCartPool` and set
`offer.savedCartDays`. Upgrades preserve owned files. Copy the
`offer.savedCartDays` entry from a clean starter into your
settings host in the owned directory. Owned clients need their own comparison and
session handling. Set the value to zero to disable the feature. Payment
continuation still uses the original order.

The native sandbox starter can collect one payment for products with
different renewal intervals. Each interval has its own subscription after
the first shared delivery.

Migration: Follow “Offer separate renewal intervals” in the starter
customization guide. Apply the three purchase group migrations before
upgrading hosts and workers. Copy the new setting descriptor into the
owned settings host and update any owned cart and review components
before enabling `offer.independentRenewals`. The default remains one plan.

### Review renewal terms before placing a subscription

Fresh subscription orders require the reviewed notice even without a promotion.
The database host refuses missing or changed disclosures before creating the order.
Keep the original submission and key when recovering an existing order.
A v1 cart still has a single purchase mode. Remove per-line plan, mode, cadence
or bundle fields before asking for a new quote.

Upgrade the managed host, shared client and clean templates together. A managed
store picks up the new review automatically. For a copied client, generate a
clean client in a separate candidate installation with `./lifecycle scaffold client`.
Compare its `owned/client/src` with your own. Replace unchanged copies and merge
local changes to `main`, `entry-server`, `storefront-views`, `cart`, `configurator`,
`checkout` and `payment-status` manually. Keep your brand, cart storage and
purchase keys. The upgrade preserves existing owned files. An old view can
still start but fail when it tries to place a new subscription.

Follow [Present a subscription](docs/guide/how-to/build/own-the-client.md#present-a-subscription-before-placing-the-order).
Run the starter’s `typecheck` and `test` scripts and both storefront proofs. Check the first,
second and regular payments in your own locale. If the order is paid and
activation is pending, continue reading that order. After an interruption
the operator can [repair a paid sandbox subscription](docs/guide/concepts/checkout.md#repair-a-paid-sandbox-subscription).
Never resubmit the payment. Expired v2 orders require a new checkout review
after confirming that payment did not settle.
No new installation policy is required.

### Test a mixed purchase locally

The opt-in starter offer setting `purchaseSelectionVersion: 2` accepts
keyed lines with independent purchase modes and one plan for the recurring
items. Apply the purchase selection migration before opting in. Use a fresh
tax-inclusive sandbox without an introductory campaign for the mixed demo.
Removing the setting closes new v2 purchases while preserving accepted
orders and recurring terms. See [Try two purchase modes](docs/guide/concepts/checkout.md#try-two-purchase-modes-in-one-sandbox-order).

### Offer fixed or configurable boxes

Enable v2 selections and add `offer.bundleOffers` to a tax-inclusive sandbox
after upgrading the host and workers. A copied React client can compare
`cart.tsx` and `storefront-views.tsx` with a clean client scaffold.
When upgrading an existing store, compare the new entry for
`offer.bundleSales` in a clean `owned/settings-host.ts` with your own.
The managed editor supports a confirmed change to the next eligible box.
Keep the cards and set `offer.bundleSales` to `false` to stop new sales.
See [Sell a virtual bundle](docs/guide/how-to/build/bundles.md#sell-a-virtual-bundle).

## [1.13.0]

- Publishable on the npm `latest` dist-tag as `1.13.0`, from tag
  `openlup-core-v1.13.0`.
- Updated the reader guide and starter documentation (`migrate-to-storefront-skeleton.md`, `customize-the-starter.md`, `concepts/subscriptions.md`, `upgrade/database-migrations.md`, and `upgrade/v1-13-0.md`, plus monorepo `docs/platform/` guides) for the thin storefront skeleton layout and `renewal.enabled` starter settings discovery. No `@openlup/core` runtime export or SQL schema change.

### Starter application (examples/neutral-store)

- Added the thin storefront skeleton layout (`./lifecycle scaffold skeleton`) with 8 consolidated `owned/` modules, pre-scaffolded React + Vite + SSR `owned/client/`, `_managed/` runtime isolation, complete typed operations, and wired ESLint guardrails in `verify`, plus buyer-flow, quote/consent, tax-pending, ROSCA disclosure server verification, `providerBindings`, and `--serve-single-port` fixes (`FE-FIX-R`).
- Added the `examples/neutral-store/release-inputs/openlup-core-v1.12.0/` carrier pair (retained alongside `1.7.0–1.11.0`) and enforced prior-pair retention in `bumpSet`.
- Expose the starter's existing sandbox renewal switch as `renewal.enabled`
  through its owned settings bindings and the starter settings catalogue.
  New and upgraded stores retain their existing renewal default and policy.

Migration: In an upgraded starter, copy the `renewal.enabled` entry from the
matching starter's `owned/settings-host.ts` into the `entries` registry, beside
`renewal.retryBackoffHours`. Apply just the new entry to a customized host and
keep a compatible entry you already own. Verify it through the starter settings catalogue. A missing entry returns
`commerce_setting_unknown`. A non-boolean value fails the settings check.
The binding reads the existing `owned/renewal.config.ts` value. No installed
policy or provider changes are required. No `@openlup/core` code changes required.

## [1.12.0]

- Publishable on the npm `latest` dist-tag as `1.12.0`, from tag
  `openlup-core-v1.12.0`.

- Updated the reader guide (`configure-settings.md`, `settings-catalogue.md`, `cli.md`, `maturity.md`, `adopt-from-npm.md`, `customize-the-starter.md`, `resume-checkout-in-the-browser.md`) for `openlup settings diff`, CLI-only `openlup settings apply`, `defineAppSetting`/`bindInstalledSettings`, promoted `@openlup/platform/storefront` and `@openlup/platform/marketing` exports, and the starter's `owned` `package.json` and host provider-slot layout. No `@openlup/core` runtime export or schema change.

Migration: None for `@openlup/core` imports. Starters upgraded from `1.11.0` move `package.json` to `owned` ownership and gain the host provider slot and installed-settings bindings (`examples/neutral-store/owned/settings-host.ts`).
