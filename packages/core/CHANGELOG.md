# Changelog

Notable changes to this public-source workspace package are recorded here.
“Unreleased” means no npm version carries the change yet; immutable OpenLup
source previews may already ship some changes, and their release notes say
which. Stable APIs follow SemVer from 1.0.0; experimental symbols and test-support
subpaths retain their declared limits. This file keeps the current release and the two previous ones;
earlier releases are recorded verbatim in `CHANGELOG-HISTORY.md`
in the source repository.

## [Unreleased]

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

## [1.11.0]

- Publishable on the npm `latest` dist-tag as `1.11.0`, from tag
  `openlup-core-v1.11.0`.

- The reader guide's managed-SQL restore runbook
  (`how-to/operate/run-managed-sql-on-plain-postgresql.md`) now drives the
  restore through libpq service names (`SOURCE_SERVICE`, `TARGET_SERVICE`)
  instead of connection URLs, runs as one fail-closed Bash script, and adds a
  pre-fence database property check, a writer fence, a source Auth ledger
  admission checked against the pinned Auth image's `migrationVersions`, a
  discard rule for failures after the first target write, and the procedures
  "Qualify an Auth image" and "Rehearse a collation version change". A restore
  may declare one ordered `COLLATION_VERSION_DELTA` and target-provided
  extensions; both are admitted by the repository's restore checks, which are
  not shipped in the npm packages. The runbook also documents how the fenced
  restore treats provider settings and routine bodies: the source profile pins
  provider settings by role, scope, name and value, and a pinned row is dropped
  or translated to an exact replacement (including the legacy `"$user"`
  search path); a restored setting outside the setting value grammar refuses unless the
  adopter role map lists it in `deferredSettings`, which are applied after
  verify and checked with an acceptance query; `routineExceptions` waive named
  rules for one routine pinned by its definition digest; the routine scanner
  admits `DO` only as an `ON CONFLICT` action and `set_config` only with a
  custom placeholder name; and every refusal names its object and rule, and for
  a routine its definition digest, without printing a setting value. The
  runbook also states how the fenced restore classifies provider-side objects
  by exact source-profile pins (excluded extension roots and members,
  bootstrap-owned `pg_trgm`, event-trigger handlers, grants to excluded
  provider roles, the provider-owner translation of a schema, provider role
  attributes and memberships), translates a `BYPASSRLS` role only when the
  source profile says so and creates the exact `openlup_bypass_<role>`
  policy itself on a table the provider owner owns while refusing on a table
  an adopter role owns, admits composite types, view `WITH (...)` options and
  constraint triggers in the form `pg_dump` 17 writes, and states the
  `cloudsql` grantor and metadata rules. It adds the bypass check to run after
  every Auth upgrade on the target.
- The reader guide documents the account timeline anchors and fixture states
  (`reference/storefront-scenarios.md`, anchor label tables in
  `how-to/build/resume-checkout-in-the-browser.md`) and lists the new
  experimental storefront symbols in `reference/maturity.md`.
- Starter application (`examples/neutral-store`): serves owned account, sign-in,
  repair and terms views, keeps managed account sub-routes intact, preserves the
  `noindex` header on account sub-routes, scopes fixture save-offer and timeline
  events to the timeline query, treats home and account paths as exact across
  locales, aligns the scaffold's auth and order hooks with support for
  multiple subscriptions, renders localized subscription offer prices on the
  server-rendered product page and in the browser product view consistently with
  `evaluateOffer` (the home and catalogue server renders carry the same offers
  in the hydration state), renders a buyer-clean checkout summary and payment status (localized product names and a human-readable order reference instead of raw SKUs and attempt payloads, and no internal codes shown to the buyer while `data-refusal-code` keeps the semantic diagnostic), adds a fixture-preview state navigation bar, and hardens the `#root` hydration injection. `how-to/build/own-the-client.md` now lists the scaffolded
  storefront modules and which routes are server-rendered.

Migration: None for installed packages. An operator following the restore
runbook should create `pg_service.conf` entries for the source and the target
and follow the updated steps; the earlier URL-based commands are replaced. A
starter application takes the changed files through the usual managed-file
upgrade described in the starter ownership guide.
