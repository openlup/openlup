# Changelog

Notable changes to this public-source workspace package are recorded here.
“Unreleased” means no npm version carries the change yet; immutable OpenLup
source previews may already ship some changes, and their release notes say
which. Stable APIs follow SemVer from 1.0.0; experimental symbols and test-support
subpaths retain their declared limits. This file keeps the current release and the two previous ones;
earlier releases are recorded verbatim in `CHANGELOG-HISTORY.md`
in the source repository.

## [Unreleased]

## [1.21.0]

- Publishable on the npm `latest` dist-tag as `1.21.0`, from tag
  `openlup-core-v1.21.0`.
- The Core runtime, contracts, and exports are unchanged from `1.20.0`. Updated bundled reader guide, `v1-21-0.md` upgrade notes, and release index.

## [1.20.0]

- Publishable on the npm `latest` dist-tag as `1.20.0`, from tag
  `openlup-core-v1.20.0`.

## [1.19.0]

- Publishable on the npm `latest` dist-tag as `1.19.0`, from tag
  `openlup-core-v1.19.0`.

### Raise minimum Node.js runtime to >=24.22.1 (security-hardening)

- Raise the minimum supported Node.js runtime in `@openlup/core` `engines.node` to `>=24.22.1` under `SECURITY.md`'s `security-hardening` exception, update the starter container image pin to `node:24.24.0-bookworm-slim` (bundling npm `11.21.3`), and enforce full `major.minor.patch` `engines.node` minimums in `openlup-context doctor`.

Migration: Previously `@openlup/core` declared `engines.node: ">=24"` (admitting Node `24.0.0` through `24.22.0`). This release narrows `engines.node` to `>=24.22.1` under `SECURITY.md` (`security-hardening`) and rejects earlier Node `24.x` runtimes in `openlup-context doctor`. Before installing or upgrading to this release, upgrade local, CI, and production Node.js runtimes to `>=24.22.1` (`24.24.0` recommended).

### Inspect and change delivery protection in the local starter

Upgrade the managed lifecycle and installation files together. For a pristine
`owned/settings-host.ts`, take the target copy. For a customized file, retain
your declarations and copy the command hint into the effect of
`purchase.deliveryAlignment` if registered. Older help text still works.
In the upgraded starter, run the settings script with `check` and rebuild with `./lifecycle up`. No new
startup refusal or database change is required. Inspect the running store
with `./lifecycle delivery --configuration supplements`, substituting your
configuration ID. Preview and explicitly apply only an intended mode change.
