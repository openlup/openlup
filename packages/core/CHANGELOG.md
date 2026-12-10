# Changelog

Notable changes to this public-source workspace package are recorded here.
“Unreleased” means no npm version carries the change yet; immutable OpenLup
source previews may already ship some changes, and their release notes say
which. Stable APIs follow SemVer from 1.0.0; experimental symbols and test-support
subpaths retain their declared limits. This file keeps the current release and the two previous ones;
earlier releases are recorded verbatim in `CHANGELOG-HISTORY.md`
in the source repository.

## [Unreleased]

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
