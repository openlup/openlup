# Changelog

Notable changes to this public-source workspace package are recorded here.
“Unreleased” means no npm version carries the change yet; immutable OpenLup
source previews may already ship some changes, and their release notes say
which. Stable APIs follow SemVer from 1.0.0; experimental symbols and test-support
subpaths retain their declared limits. This file keeps the current release and the two previous ones;
earlier releases are recorded verbatim in `CHANGELOG-HISTORY.md`
in the source repository.

## [Unreleased]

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

## [1.7.0]

- Publishable on the npm `latest` dist-tag as `1.7.0`, from tag
  `openlup-core-v1.7.0`.

### Starter application (examples/neutral-store)

The starter validates account, subscription, return and catalogue action contracts declared in `shared/operation-types.ts`. If a binding returns an invalid success, keep the command key and reread the affected state before repeating an action that can write.

- A manually declared React/Vite starter client can build, type-check and run from the single npm installation at the application root. Set `host.client.dependencyMode` to `"application"` and use the Vite commands documented in the starter guide.

Migration: Upgrade replaces pristine managed client dispatch, development scripts and the application package manifest. Reconcile customized copies with the target files and install the new root lock with `npm ci`. Keep existing owned declarations, source and isolated npm files. Application mode refuses local npm recipes or installs, missing root lock entries or installed packages, and unsupported build or development commands. Run `npm install` at the application root and commit the lockfile if a required lock entry is missing. No installed-policy step.

The starter documents quote, checkout, payment and sign-in contracts in `shared/operation-types.ts`. If an installed binding returns an invalid success, the action answers `starter_response_invalid` and the purchase client can reread authoritative state with the original command identity.

- Copy checkout, payment status and recovery with `./lifecycle scaffold client` after the application root install. The command activates the copied client for an absent or byte-pristine proof declaration. Live fixture preview labels owned checkout with the same simulated-order message as built preview.

Migration: Upgrade replaces the pristine managed scaffold, template, host and development files and removes the managed template’s npm recipe. Reconcile customized managed files with the target and retain existing owned proof, client source and isolated npm files. New copies use the root install. For edited proof files merge the printed host declaration. If activation stops after copying, follow the reported recovery paths and run fixture proof before removing them. No installed-policy step.
