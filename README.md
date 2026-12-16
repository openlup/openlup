# OpenLup

**Subscription-first, open-source commerce for physical products.**

OpenLup gives your TypeScript application the commerce engines a
recurring-order store needs: renewals, dunning and payment recovery, checkout,
fulfilment, invoicing and customer self-service, as npm packages for Node.js and
PostgreSQL. Your application owns its brand, catalogue, policies and
integrations; OpenLup supplies reusable engines and contracts, on code you own.

Shaped by real subscription-commerce work at [Velipet](https://velipet.com/)
and designed for development with AI agents, OpenLup combines explicit domain
boundaries, typed ports and executable contract checks.

[Reader guide](packages/core/docs/guide/README.md) ·
[Start here](packages/core/docs/guide/start/README.md) ·
[Apache-2.0](LICENSE)

<a id="status-development-preview"></a>

## Status: stable 1.x

OpenLup 1.0.0 began the stable 1.x line; the current npm package set is 1.13.0.
The [stability reference](packages/core/docs/guide/reference/stability.md#public-api)
owns the compatibility commitment and links to the generated subpath classifications.
The [support window](.github/VERSIONING_AND_EOL.md#support-window) and
[supported installation](.github/INSTALL_SUPPORT_POLICY.md) define what to rely on.
Source availability and a successful build do not establish production readiness.

The prepared 1.14.0 set adds the Background Work & Reliability foundation
(atomic `AggregateOutboxStore` + `admitAndClaimAggregateBatch` +
`runImmediateAggregateDrain` with `sql/0003_outbox_claim_aggregate_batch.sql` on
`@openlup/outbox`, neutral `@experimental` HTTP/polling schedulers,
`composeStoreJobs` + 9 domain job builders + `openlup jobs` CLI/CAS
change-control, versioned SQL `v4` job controls/receipts, `settings apply`
content-hash CAS, and optional `storeJobs` mounting in `owned/host-mount.ts`),
adds opt-in independent renewal intervals, virtual bundles, `schemaVersion: 2`
checkout goals, and `createPostgresCommerceSettlementReadPort` with additive
native (`20261207140007`, `20261207140009`–`20261207140017`, `20261207140019`,
`20261207140021`) and managed (`20261207140008`, `20261207140018`,
`20261207140020`) SQL migrations, and extends
`@openlup/core/platform-runtime` with `PlatformJobClaim` runtime configuration
metadata.
See the [1.14.0 upgrade notes](packages/core/docs/guide/upgrade/v1-14-0.md).

The 1.13.0 set adds the thin storefront skeleton layout
(`./lifecycle scaffold skeleton`, 8 consolidated `owned/` modules,
pre-scaffolded React + Vite + SSR `owned/client/`, `_managed/` runtime
isolation, complete typed operations, and `@experimental`
`createStorefrontEslintConfig` guardrails on `@openlup/platform/lifecycle`),
tightens `--target-url` publish-gate digest binding, SSRF/redirect/timeout
limits, buyer checkout/cart/payment flows, ROSCA disclosure server verification,
and quote/subscription guards (`FE-FIX-R`), adds bounded native renewal retry
scheduling with `preparedTimeoutMs` escalation (`prepared_timeout_escalated`),
bounded stock-wait scans, transactional package-edit locking, opt-in exhaustion
pauses (`pausePostgresSubscriptionAfterExhaustion`), HTTP endpoint ownership
catalogue docs, and `renewal.enabled` starter settings discovery (shipping 3
additive native SQL migrations).
See the [1.13.0 upgrade notes](packages/core/docs/guide/upgrade/v1-13-0.md).

The 1.12.0 set adds read-only `openlup settings diff` and CLI-only
`openlup settings apply` (with `pg_catalog` rail probing, `--dry-run`,
`--export-sql --rail native|managed`, `--expected-revision`, `--database-url-file`,
`check --all-configurations`, and kill-switch protection while keeping
`openlup settings mcp` strictly read-only), adds `@experimental defineAppSetting`
and `bindInstalledSettings` on `@openlup/platform/operations/server`, adds
`AutomaticRenewalRunDeps.taxDeferralCapMs`, `"2_months"` parity on save-offer
pause presets, and two packaged `code` catalogue entries
(`subscriptions.renewalTaxDeferralCapHours`, `identity.operatorInvitationTtlSeconds`),
promotes `@openlup/platform/storefront` display-amount, quote and subscription
action-availability exports plus `@openlup/platform/marketing`'s
`productWithOffersLd` to stable, adds experimental `evaluateStorefrontPublishGate`
on `@openlup/platform/lifecycle`, admits optional declared channel widths in
`evaluateStorefrontFlow`, and moves starter `package.json` to `owned` ownership
with a host provider slot and installed-settings bindings (shipping no SQL migration).
See the [1.12.0 upgrade notes](packages/core/docs/guide/upgrade/v1-12-0.md).

The 1.11.0 set adds the optional `retryAttempt` on `HostedRenewalDue`
so the hosted renewal mechanism refuses a stale due selection
(`renewal_selection_stale`) before any write instead of preparing the next
dunning retry rung early, adds account timeline states, storefront anchors and
the experimental `formatDecimalAmount` on `@openlup/platform/storefront`,
documents the managed-SQL restore runbook's service-name, Auth ledger,
collation-version, extension, provider-setting, routine-body and provider-side
object admission steps, adds the `market.minimumProductPayableMinor` settings
catalogue entry and a connected `show` reader for `subscriber_winback_policy`,
and serves owned account, sign-in, repair and terms views, consistent
subscription offer prices on the product page and a buyer-clean checkout and
payment status in the starter (shipping no SQL migration).
See the [1.11.0 upgrade notes](packages/core/docs/guide/upgrade/v1-11-0.md).

The 1.10.0 set adds the experimental `@openlup/platform/blob/gcs`
entry for create-only, exact-length or capped signed Cloud Storage uploads,
adds experimental quote sessions, quote views and display amounts on
`@openlup/platform/storefront`, promotes purchase continuation to stable, adds
the pre-checkout quote flow with starter UI, adds `openlup-context repo` for
source checkouts, and refuses stale request clocks in subscription pause writes
(shipping one additive native platform SQL migration and one managed forward).
See the [1.10.0 upgrade notes](packages/core/docs/guide/upgrade/v1-10-0.md).

The 1.9.0 set adds vendor-neutral `ExternalFraudPort` and
`DisputeAutomationPort` (with conformance runners on `@openlup/platform/risk*`),
`ReturnsPort` (with `runReturnsPortConformance` on `@openlup/platform/fulfillment*`),
and `HelpdeskPort` (with `runHelpdeskPortConformance` on
`@openlup/platform/account-support*`), adds storefront value anchors, per-tier
viewport widths, and managed-to-owned upgrade handoff in
`@openlup/platform/storefront` and `./lifecycle`, fixes multi-page pagination
in `VercelBlobStorage.listDetailed(prefix)`, updates the Provider Recipes and
browser checkout-flow guides, wires `ownedPaymentAdapters` and stronger recovery
lineage/action fences in the starter, and resolves 13 confirmed bugs across
inventory settlement reservations, catalogue tax-class withdrawals and
tax-exclusive pricing, subscription dunning/stock-wait/clock handling, Node HTTP
malformed URL containment, customer recovery conflicts, promotion-code sub-floor
carts, Core amountless refund events, and starter checkout/recovery (shipping
three additive native platform SQL migrations and two managed forwards). See the
[1.9.0 upgrade notes](packages/core/docs/guide/upgrade/v1-9-0.md).

The 1.8.0 set adds per-product `taxClass` and per-SKU `taxClassOverride`
on governed catalogue drafts and publications (with one additive platform SQL
migration), opt-in tax-inclusive EU/VAT invoice projection
(`localDocumentTaxMode: "captured_inclusive_vat"` and
`projectPostgresTaxInclusiveInvoicePositions`), vendor-neutral
`ConversionEventPort` and PII hashing helpers with the new
`@openlup/platform/marketing/testing` conformance subpath, `SmsTransport` and
SMS `MarketingSync` extensions with communications conformance runners,
`PaymentAdapter` US hardening (`ach`, widened `refundCreate` and
`authorizationCaptureSplit` capabilities, `event-delta` refunds, and `hmac-sha1`
webhook auth), `CarrierTrackingPort` and `AddressValidationPort` with shipping
conformance runners, and `openlup recipe doctor` plus read-only
`openlup recipe mcp` while retiring the monorepo `recipes/` incubator in favor
of `openlup/recipes`. The starter validates all managed action contracts and
runs the owned checkout client through the shared checkout flow. See the
[1.8.0 upgrade notes](packages/core/docs/guide/upgrade/v1-8-0.md).

The 1.7.0 set adds an experimental browser-safe retention entry,
`@openlup/platform/subscriptions/retention`, with the cancellation-offer policy,
pause vocabularies and strict parsing of managed account retention rows. It
restores the 1.5.1 input read order of `buildSubscriptionInventoryForecast`,
lets fulfillment dispatch recipients carry an optional subdivision code,
and the starter validates its typed action contracts and can build an owned
React and Vite client from the application root install. An experimental
`@openlup/platform/recipe-guardrails` entry validates provider recipe and CSP
manifests, and `openlup recipe` gains remote registries and wiring plans.
Inclusive composed quotes can pin per-SKU VAT class rates. Mixed-VAT carts can take order-total discounts once the host applies
the matching forward migration and opts in with `mixedVatOrderDiscounts`. See
the [1.7.0 upgrade notes](packages/core/docs/guide/upgrade/v1-7-0.md).

The 1.6.0 set helps adopters run the managed SQL chain on plain PostgreSQL 17.
The [replay and restore recipe](packages/core/docs/guide/how-to/operate/run-managed-sql-on-plain-postgresql.md)
covers restricted database administration, Auth and PostgREST, a managed-dump
restore and a Cloud SQL replay profile. Applications can compose private blob
reads and signed URLs separately, with optional create-only and exact-length S3
uploads after verifying their endpoint. See the [1.6.0 upgrade notes](packages/core/docs/guide/upgrade/v1-6-0.md).

New in 1.5.0 ([upgrade notes](packages/core/docs/guide/upgrade/v1-5-0.md)):

- Opt-in, experimental tax-exclusive commerce for native PostgreSQL stores:
  net price lists, destination tax through a tax calculation port, and
  `net_fixed` subscriptions whose renewals recalculate tax. `storefrontCapabilities`
  still reports end-to-end destination tax at checkout as not yet supported.
- Opt-in tax-inclusive baskets with several VAT rates in one store.
- Stable storefront continuation contracts: your own UI resumes one purchase
  across reloads and lost responses.
- Offline upgrade tooling: `openlup-context impact`, `doctor` and `agents-sync`.
- A renewal billing fix that refuses a stale renewal snapshot instead of
  charging a pre-edit amount.

## Shaped by a real business

OpenLup's development is grounded in [Velipet](https://velipet.com/), a D2C
physical-product subscription business. Its commerce workflows have been
developed and exercised against that real use case, including the practical
relationship between recurring orders, customer choices and physical deliveries.
Those requirements shape the reusable platform contracts and regression tests.

Velipet also exercises the full first-party adoption loop: changes go through
OpenLup's admission and review process, packages are published through the release
process, and the application adopts the published packages. This is dogfooding
across the delivery lifecycle, with feedback from application use returning to
the platform.

Velipet is first-party operating experience. It is not independent-adopter
certification, and it does not mean every extracted npm module or public
reference profile reproduces the complete Velipet application. Velipet retains
its own brand, catalog, policies and provider composition.

[![Velipet's English storefront, a first-party D2C application shaped by OpenLup commerce work](docs/platform/assets/velipet-storefront-en.png)](https://velipet.com/en)

*Velipet's English storefront. Application-specific branding and content;
not the generic OpenLup reference profile.*

## Is OpenLup for you?

Read the [overview](packages/core/docs/guide/start/README.md) for application ownership, package choices and next steps.

## Why OpenLup
Moved to [Subscription delivery alignment](packages/core/docs/guide/concepts/subscriptions.md#subscription-delivery-alignment).

## Choose an evaluation path

Compare the [evaluation boundaries](packages/core/docs/guide/reference/limits.md#evaluation-boundaries) before selecting packages, the starter or a source reference.

### Use OpenLup in your application

From your application's root, using Node 24 and npm 11.19.0, look up the published package-set version:

```sh
npm view @openlup/core version
```

Replace `<version>` with that exact value:

```sh
npm install --save-exact @openlup/core@<version>
```

Use the same exact version for every `@openlup/*` package you install. See
[installation and application instructions](packages/core/docs/guide/start/README.md#install-the-packages).

### Run the starter store

Start from the [demo store](https://github.com/openlup/demo-store), a
first-party store built only from published npm packages (its `package.json`
names the set it pins, which can trail the latest release), or use the
[release-matched starter inputs](docs/platform/DISTRIBUTION_EVIDENCE.md#released-starter-inputs).
The local demonstration supports both subscriptions and one-time purchases.
Select the supported artifact set under the [install policy](.github/INSTALL_SUPPORT_POLICY.md).

### A small example

Calculate renewal-payment retry times with an application-supplied policy:

```ts
import { nextRetryAttemptAt } from "@openlup/core/subscription";

const failedAt = "2026-01-10T09:00:00.000Z";
const cadence = { backoffHours: [24, 72] };

nextRetryAttemptAt(failedAt, 1, cadence); // "2026-01-11T09:00:00.000Z"
nextRetryAttemptAt(failedAt, 2, cadence); // "2026-01-13T09:00:00.000Z"
nextRetryAttemptAt(failedAt, 3, cadence); // null: the retry budget is exhausted
```

This calculates a time; it does not schedule work, persist state or charge.
Continue with the [example explanation](packages/core/docs/guide/start/tutorial.md#calculate-a-retry-time)
and the [database tutorial](packages/core/docs/guide/start/tutorial.md).

## Packages and architecture

| Package | Responsibility | Export maturity |
| --- | --- | --- |
| [`@openlup/core`](packages/core/README.md) | Commerce contracts and pure engines | [Core table](packages/core/docs/guide/start/README.md#openlupcore) |
| [`@openlup/outbox`](packages/outbox/README.md) | Transactional enqueue and dispatch | [Outbox table](packages/core/docs/guide/start/README.md#openlupoutbox) |
| [`@openlup/platform`](packages/platform/README.md) | Server infrastructure and optional commerce services | [Platform table](packages/core/docs/guide/start/README.md#openlupplatform) |

Read [architecture and ownership](packages/core/docs/guide/concepts/architecture-and-ownership.md)
for package composition and application boundaries.

The reference UI uses React, Vite and Tailwind CSS; Core does not require that
frontend stack. Browser-shareable contracts stay separate from server execution.
Provider SDKs, environment readers and payload translation belong behind adapters.
Each deployment serves one store. Portable PostgreSQL works without Supabase.
The managed Supabase installation has its own migration history.

## What is already in the repository

- **Subscriptions:** activation, cadence, automatic renewal from frozen terms,
  payment retries, dunning and recovery links, and delivery alignment.
- **Checkout and payments:** server-authoritative quotes, guest checkout,
  prepared payment attempts, verified provider evidence and reconciliation.
- **Fulfilment and invoicing:** paid handoff, fenced dispatch, tracking, stock
  reservations, and invoice issue, correction and reversal.
- **Catalogue, pricing and tax:** governed catalogue publication on native
  PostgreSQL, promotions, tax-inclusive pricing, and the opt-in tax-exclusive
  and mixed-VAT paths above.
- **Customer self-service:** order and invoice history; pause, skip, resume and
  cancel; date, item, address and payment-method changes.
- **Runtime:** transactional outbox, lease-aware scheduled jobs, HTTP and BFF
  dispatch, and the packaged PostgreSQL migration catalogue.

The [platform source map](docs/platform/SOURCE_MAP.md) lists every domain with
its owner and code paths; the [maturity reference](packages/core/docs/guide/reference/maturity.md)
classifies each subpath.

## Current limits and direction

Use the [release evidence boundary](packages/core/docs/guide/reference/stability.md#release-evidence)
for first-party consumer evidence and the [database upgrade policy](packages/core/docs/guide/upgrade/database-migrations.md#check-application-compatibility)
for schema and code-rollback limits.

Native account snapshot composition requires explicit saved-address, billing,
preference, event and private-profile sources. Missing sections and newsletter
grants without evaluator evidence refuse `host_binding_required`. Historical
order detail without captured money refuses `native_account_order_money_unavailable`;
summary and line readers retain recorded money. Paid activation gaps are keyed
by order, without inventing a subscription association.

Root `ui-*` neutrality counts remain shrink-only reference-source debt; copying
root pages takes on that debt. Neutral starter and deployment examples are
constrained to system fonts only.

U.S. tax-exclusive commerce ships opt-in and experimental in 1.5.0, switched off
by default. Selling live in the United States waits on a legal, tax and
operational pilot gate, and OpenLup makes no legal or tax compliance claim. The
[storefront capability list](packages/core/docs/guide/reference/storefront-capabilities.md)
states what a selling store may need and whether this version supports it.

U.S. market readiness is the current priority. Provider recipes and storefront
rails are in active development alongside it; the settings configurator and
hostability (hosted runs and provider portability) follow. The
[roadmap](ROADMAP.md) carries status and order, which are plans rather than
release commitments.

Read [current limits](packages/core/docs/guide/reference/limits.md) and [versioning and stability](packages/core/docs/guide/reference/stability.md).

## Designed for development with AI agents

Start with your application's instructions and the [installed-version guide](packages/core/docs/guide/README.md#instructions-for-agents); platform contributors start with [AGENTS.md](AGENTS.md).

## Source checkout verification

From the selected immutable checkout, use its recorded Node/npm toolchain:

```sh
npm ci
npm run pretest
npm run oss:published-tree -- --policy
npm run oss:published-tree -- --inventory
npm run oss:published-tree -- --typecheck
npm test
npm run build
```

These commands build the default static reference. The default source reference admits GET/HEAD catalogue/item and health reads;
checkout, subscriptions, admin, API/BFF, cron and mutations refuse. The opt-in
subscription reference covers one recurring product with captured payment,
confirmed email sign-in, owned order/subscription reads and renewal-date change.
Automatic renewal, fulfillment, failed-renewal recovery and the complete
late-delivery journey remain outside that profile.
Database tests require Docker
and owned disposable services; the opt-in subscription reference additionally
requires the Supabase CLI. Follow [test scope and diagnostics](CONTRIBUTING.md#test-scope-and-diagnostics)
for execution and interpretation, and the [guide's evaluation boundaries](packages/core/docs/guide/reference/limits.md#evaluation-boundaries)
for reader setup.

## Source preview integrity

The public tree exposes its [policy registry](config/openlup-policy-registry.json),
[publication catalogue](config/openlup-publication-catalog.json) and
[source-release contract](config/openlup-source-release-contract.json).
These machine-readable inputs let a checkout validate its declared source and
policy boundaries. They are not a release receipt or a support promise.
The [publication completeness policy](.github/PUBLICATION_COMPLETENESS.md)
explains their evidence boundary; the source checks above validate the selected
revision without copying moving gap counts into this page.


## Documentation and contribution

- [Reader guide](packages/core/docs/guide/README.md), [glossary](packages/core/docs/guide/glossary.md) and [upgrades](packages/core/docs/guide/upgrade/README.md).
- [Provider recipes catalog](https://github.com/openlup/recipes) and [provider recipe guide](packages/core/docs/guide/how-to/extend/provider-recipes.md).
- [Contributing](CONTRIBUTING.md), [maintainer documentation](docs/platform/README.md) and [source map](docs/platform/SOURCE_MAP.md).
- [Releases](https://github.com/openlup/openlup/releases) and [issue reports](https://github.com/openlup/openlup/issues).
- [Security reporting](SECURITY.md), [governance](.github/GOVERNANCE.md) and [Code of Conduct](CODE_OF_CONDUCT.md).

## Follow OpenLup
Moved to [Documentation and contribution](README.md#documentation-and-contribution).

## License and openness

OpenLup is licensed under [Apache License 2.0](LICENSE). See the [tier policy](.github/TIER_POLICY.md) for the open-core commitment.
