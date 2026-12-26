# Changelog

## [Unreleased]

## [1.19.0]

- Publishable on the npm `latest` dist-tag as `1.19.0`, from tag
  `openlup-outbox-v1.19.0`.

### Raise minimum Node.js runtime to >=24.22.1 (security-hardening)

- Raise the minimum supported Node.js runtime in `@openlup/outbox` `engines.node` to `>=24.22.1` under `SECURITY.md`'s `security-hardening` exception.

Migration: Previously `@openlup/outbox` declared `engines.node: ">=24"` (admitting Node `24.0.0` through `24.22.0`). This release narrows `engines.node` to `>=24.22.1` under `SECURITY.md` (`security-hardening`). Before installing or upgrading to this release, upgrade local, CI, and production Node.js runtimes to `>=24.22.1` (`24.24.0` recommended).

## [1.18.0]

- Publishable on the npm `latest` dist-tag as `1.18.0`, from tag
  `openlup-outbox-v1.18.0`.

## [1.17.1]

- Publishable on the npm `latest` dist-tag as `1.17.1`, from tag
  `openlup-outbox-v1.17.1`.
