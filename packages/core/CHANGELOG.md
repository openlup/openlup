# Changelog

Notable changes to this public-source workspace package are recorded here.
“Unreleased” means no npm version carries the change yet; immutable OpenLup
source previews may already ship some changes, and their release notes say
which. Stable APIs follow SemVer from 1.0.0; experimental symbols and test-support
subpaths retain their declared limits. This file keeps the current release and the two previous ones;
earlier releases are recorded verbatim in `CHANGELOG-HISTORY.md`
in the source repository.

## [Unreleased]

## [1.10.0]

- Publishable on the npm `latest` dist-tag as `1.10.0`, from tag
  `openlup-core-v1.10.0`.

### Added

- OpenLup source checkouts can use `openlup-context repo` to locate current repository code, tests, SQL and documentation. Experimental hybrid lookup uses an explicitly prepared local cache.

## [1.9.0]

- Publishable on the npm `latest` dist-tag as `1.9.0`, from tag
  `openlup-core-v1.9.0`.
- `@openlup/core/payment`: fail closed with `amount_mismatch` on amountless
  `payment.refunded` events (`amountMinor === undefined`).
- `openlup-context`: improved guide ranking, exact public symbol lookup, and
  opt-in navigation from guide sections to installed source (`--package-code`).
- Reader guide: document the 3-tier provider recipe architecture, `--registry
  official` verification, and `openlup recipe` CLI/MCP workflow in
  `docs/guide/how-to/extend/provider-recipes.md`, and fold browser checkout-flow
  guidance into `docs/guide/how-to/build/resume-checkout-in-the-browser.md`.

### Starter application (examples/neutral-store)

Wire `ownedPaymentAdapters` into native composition, strengthen recovery lineage
and action fences (including enforcing the replacement `attemptRef` redirect
guard regardless of `methodKey`), honor all `paidStatuses` (`paid`,
`fulfillment_pending`, `fulfilled`) across `checkout-flow.ts`,
`storefront-bindings.ts`, `purchase-composition.ts`, and `checkout-recovery.ts`,
add the default buyer UI stylesheet (`src/style.css`) with review terms/subscription
disclosure and `SafeOrder` totals across payment status and recovery views,
and move maintainer source-extraction notes out of the extracted starter README.

## [1.8.0]

- Publishable on the npm `latest` dist-tag as `1.8.0`, from tag
  `openlup-core-v1.8.0`.

### Starter application (examples/neutral-store)

The starter validates the input and serialized success contracts for all managed actions at their existing authority, policy and replay boundaries. Existing store mounts can keep `parseInput`. A store can also define a mount with synchronous Zod `input` and `result` schemas. The upgrade installs the managed schema files and preserves the owned mount, operation type declarations and client files. A partial schema pair or a pair combined with `parseInput` refuses startup until the mount uses one complete form.
