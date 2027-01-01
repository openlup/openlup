# @openlup/core

The foundation of OpenLup, the commerce engine agents build on: subscription-first commerce in code you own. `@openlup/core` gives your TypeScript application the contracts and pure engines behind renewals, payment-retry (dunning) schedules, bundles, pricing, promotions and fulfilment, plus the offline reader guide and the `openlup-context` agent tool. `zod` is its only runtime dependency, kernel exports perform no I/O, and every other `@openlup/*` package requires it as a peer. Part of the stable 1.x line: stable subpaths follow SemVer.

**Building a new store? Start here.** Do not assemble the store from the packages. From an empty folder, run:

```sh
npx @openlup/platform create my-store
```

It creates a working store with shop, guest checkout, subscriptions, customer panel and operator panel, then prints the command that starts it. Payments and email are simulated until you connect providers. Needs Node >=24.22.1 <25, npm, Git, tar and, to run the store, Docker. See [Customize the starter store](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/packages/core/docs/guide/how-to/build/customize-the-starter.md).

[![Node >=24.22.1](https://img.shields.io/badge/node-%3E%3D24.22.1-339933)](https://nodejs.org)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178C6)](https://www.typescriptlang.org)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue)](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/packages/core/LICENSE)
[![npm provenance](https://img.shields.io/badge/npm-provenance-CB3837)](https://www.npmjs.com/package/@openlup/core)

[Reader Guide](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/packages/core/docs/guide/README.md) ·
[Changelog](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/packages/core/CHANGELOG.md) ·
[Upgrade Guide](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/packages/core/docs/guide/upgrade/README.md) ·
[Stability Policy](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/packages/core/docs/guide/reference/stability.md#public-api) ·
[Agent Guide](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/packages/core/AGENTS.md)

## What's new in 1.27.2

Core keeps its 1.27.1 runtime and exports. The upgrade guide covers operator sign-in cooldown alignment and Render PostgreSQL 16 schema recovery and external CLI access.

Read [Upgrading to 1.27.2](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/packages/core/docs/guide/upgrade/v1-27-2.md) before updating a store.

## What's new in 1.27.1

Core keeps its 1.27.0 runtime and exports. The upgrade guide covers PostgreSQL 16 installation and starter recovery.

Read [Upgrading to 1.27.1](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/packages/core/docs/guide/upgrade/v1-27-1.md) before updating a store.

## What's new in 1.27.0

Browser code can import `MAX_CADENCE_DAYS` from `@openlup/core/subscription/limits` without loading the subscription engine. The accepted range and existing imports stay the same.

Read [Upgrading to 1.27.0](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/packages/core/docs/guide/upgrade/v1-27-0.md) before updating a store.

## What's new in 1.26.0

The starter can use an external PostgreSQL 16 database and separate web and worker processes. The guide explains how to preserve owned client files and refresh the lock after an upgrade. Core keeps its 1.25.0 runtime and exports.

Read [Upgrading to 1.26.0](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/packages/core/docs/guide/upgrade/v1-26-0.md) before updating a store.

## What's new in 1.25.0

The starter worker now schedules sandbox invoices. Stores that explicitly manage stock manually can decide return stock without a custom binding. The first manual parcel records delivery details for replacements. Preserve your store-owned files during upgrade.

Read [Upgrading to 1.25.0](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/packages/core/docs/guide/upgrade/v1-25-0.md) before you upgrade.

## What's new in 1.24.0

Readiness observations can include provider bindings, stock and proof metadata. Existing hosts can omit the new fields. When upgrading a starter from 1.23.0, keep your store-owned files and review the projection steps before using new brief fields.

Read [Upgrading to 1.24.0](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/packages/core/docs/guide/upgrade/v1-24-0.md) before you upgrade.

## What's new in 1.23.0

- Updates the bundled reader guide ([Upgrading to 1.23.0](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/packages/core/docs/guide/upgrade/v1-23-0.md)), published-package presentation verification guide, and release index while keeping `@openlup/core` runtime contracts and exports compatible with `1.22.0`.
- Starter application hardening (`examples/neutral-store`): requires explicit `stockAuthority: 'manual'` on `operator.stockCount`, serializes first-checkout stock seeding against concurrent manual `0` counts, guards renewal retries against unfinished or conflicting payment closures, rotates pending tax posting passes, preserves omitted free-shipping thresholds cleanly across both fresh and upgraded starters (`guardQuoteShipping`), and supports single-mode stores in commerce expectations. Install `@openlup/core@1.23.0` together with the matching `@openlup/outbox` and `@openlup/platform` releases.

Read [Upgrading to 1.23.0](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/packages/core/docs/guide/upgrade/v1-23-0.md) before you upgrade.

## What's new in 1.22.0

- The Core runtime, contracts, and exports are unchanged from `1.21.0`. Updates bundled reader guide, [Upgrading to 1.22.0](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/packages/core/docs/guide/upgrade/v1-22-0.md), and release index. Install `@openlup/core@1.22.0` together with the matching `@openlup/outbox` and `@openlup/platform` releases.

Read [Upgrading to 1.22.0](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/packages/core/docs/guide/upgrade/v1-22-0.md) before you upgrade.

## What's new in 1.21.0

- The Core runtime, contracts, and exports are unchanged from `1.20.0`. Install `@openlup/core@1.21.0` together with the matching `@openlup/outbox` and `@openlup/platform` releases.

Read [Upgrading to 1.21.0](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/packages/core/docs/guide/upgrade/v1-21-0.md) before you upgrade.

## What's new in 1.20.0

- The Core runtime, contracts, and exports are unchanged from `1.19.0`. Install `@openlup/core@1.20.0` together with the matching `@openlup/outbox` and `@openlup/platform` releases.

Read [Upgrading to 1.20.0](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/packages/core/docs/guide/upgrade/v1-20-0.md) before you upgrade.

## What's new in 1.19.0

- **Node.js `>=24.22.1` minimum (`security-hardening`):** Raises `@openlup/core` `engines.node` to `>=24.22.1`, updates the starter container image to `node:24.24.0-bookworm-slim` (npm `11.21.3`), and enforces `major.minor.patch` `engines.node` floors in `openlup-context doctor`.
- **Starter delivery protection command:** Updates managed lifecycle and starter wiring so `purchase.deliveryAlignment` can be inspected and configured through `./lifecycle delivery`.

Read [Upgrading to 1.19.0](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/packages/core/docs/guide/upgrade/v1-19-0.md) before you upgrade.

## What's new in 1.18.0

- `checkReadiness` (`./readiness`) keeps an incomplete loader inventory unknown and blocking, and reports conflicts that it did see separately. The optional `purchaseModes` lets a store that sells only subscriptions prove its quote.
- `nextRetryAttemptAt` and `shouldScheduleRetry` (`./subscription`) schedule an automatic charge only for a verified `soft_retryable` or `soft_retry_delayed` class. A call without a class schedules nothing.
- The guide has a new page about a store from a store brief. It also describes the starter's background worker, backup and restore, how to confirm a warehouse count, and how the store ends a renewal payment without a result.

Read [Upgrading to 1.18.0](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/packages/core/docs/guide/upgrade/v1-18-0.md) before you upgrade.

## What's new in 1.17.0

- The Core runtime and exports are unchanged. Install Core together with the matching Platform and Outbox packages.
- The upgrade guide covers 15 native migrations, a starter refusal for providers mounted on unused seams, and the steps for paid orders whose subscription never started.

Read [Upgrading to 1.17.0](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/packages/core/docs/guide/upgrade/v1-17-0.md) before you upgrade.

## What's new in 1.16.0

- `v2` checkout observations (`StorefrontReadinessObservation` on `./readiness`) can record validated virtual boxes (`line.bundle`) and renewal groups alongside SKU lines.
- `buildLineBreakdown` (`./pricing`) emits `reason_code: "subscription_price_fallback"` `mode_discount` entries when fallback pricing resolves below the one-time anchor, and `openlup-context mcp --checkout-report` surfaces `currentReadiness: "unverified"` with optional `client` and `recheck` summaries.

Read [Upgrading to 1.16.0](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/packages/core/docs/guide/upgrade/v1-16-0.md) before you upgrade.

## Which `@openlup/*` package do I need?

| Package | Role | Install when you need |
| --- | --- | --- |
| [`@openlup/core`](https://www.npmjs.com/package/@openlup/core) | Pure TypeScript kernels & contracts | I/O-free subscription, bundle, pricing, promotion, fulfilment, readiness and outbox contracts (required peer of every other `@openlup/*` package) |
| [`@openlup/outbox`](https://www.npmjs.com/package/@openlup/outbox) | Transactional PostgreSQL outbox rail | Transactional PostgreSQL event enqueue, at-least-once dispatch, lease-bound schedules, and handler composition |
| [`@openlup/platform`](https://www.npmjs.com/package/@openlup/platform) | Full Node.js & PostgreSQL commerce runtime | Headless checkout, payments, subscriptions, fulfillment, invoicing, promotions, catalog, identity, migrations, and HTTP/BFF server runtime |

## Install & Quickstart

Pin exact versions and upgrade all `@openlup/*` packages together. Node 24.22.1 or newer is required.

```sh
npm install --save-exact @openlup/core
```

```ts
import { platformEnvSchema } from "@openlup/core/platform-runtime";

const env = platformEnvSchema.parse({ APP_BASE_URL: "https://shop.example" });
```

Declaration maps connect `dist/` declarations to shipped `src/`; JavaScript source maps are not shipped. Read the [Agent Guide](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/packages/core/AGENTS.md) for the compiled wiring example and application ownership boundaries, or start with the [Adoption Guide](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/packages/core/docs/guide/start/adopt-from-npm.md) and [Tutorial](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/packages/core/docs/guide/start/tutorial.md).

## Package Surface Maturity

| Export | Role | Maturity | Package smoke |
| --- | --- | --- | --- |
| `./bundle` | kernel | stable | `smoke/subscriptionBundleStandalone.test.ts` |
| `./catalog` | kernel | stable | `smoke/catalogStandalone.test.ts` |
| `./catalog/identifiers` | kernel | stable | `smoke/catalogStandalone.test.ts` |
| `./catalog/quantities` | kernel | experimental | `smoke/catalogStandalone.test.ts` |
| `./commerce-status` | kernel | stable | `smoke/paymentStandalone.test.ts` |
| `./company-identity` | kernel | experimental | `smoke/companyIdentityStandalone.test.ts` |
| `./fulfillment` | kernel | stable | `smoke/fulfillmentStandalone.test.ts`<br>`test/fulfillmentStatusMap.test.ts`<br>`test/fulfillmentTrackingProgress.test.ts`<br>`test/fulfillmentCurrentParcel.test.ts`<br>`test/fulfillmentNormalizedFacts.test.ts` |
| `./inventory` | kernel | stable | `smoke/inventoryStandalone.test.ts` |
| `./marketing/research` | kernel | experimental | `smoke/marketingResearchStandalone.test.ts` |
| `./partners` | kernel | stable | `smoke/partnersStandalone.test.ts` |
| `./payment` | kernel | stable | `smoke/paymentStandalone.test.ts` |
| `./platform-runtime` | kernel | stable | `smoke/platformRuntimeStandalone.test.ts` |
| `./pricing` | kernel | stable | `smoke/pricingStandalone.test.ts` |
| `./promo` | kernel | stable | `smoke/promoStandalone.test.ts` |
| `./risk` | kernel | stable | `smoke/riskStandalone.test.ts` |
| `./shipping` | kernel | stable | `smoke/shippingStandalone.test.ts` |
| `./subscription` | kernel | stable | `smoke/subscriptionBundleStandalone.test.ts` |
| `./subscription/limits` | kernel | stable | `smoke/subscriptionBundleStandalone.test.ts` |
| `./outbox` | kernel | stable | `smoke/outboxStandalone.test.ts` |
| `./readiness` | kernel | stable | `smoke/readinessStandalone.test.ts` |
| `./standard-schema` | kernel | experimental | `smoke/standardSchemaStandalone.test.ts` |
| `./testing` | testing | testing | `smoke/testingStandalone.test.ts` |

The table follows `release-gates.json`: stable exports follow SemVer from `1.0.0`; experimental and testing exports are excluded; `./package.json` exports the manifest itself. See the [release evidence boundary](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/packages/core/docs/guide/reference/stability.md#release-evidence) and [glossary](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/packages/core/docs/guide/glossary.md).

## Key Domain Contracts

- **Subscriptions & bundles (`./subscription`, `./bundle`):** Renewal cycle math, payment-retry timing, monotonic late-delivery clamping (a late delivery extends the next cycle and never stacks deliveries), bundle composition and cadence contracts.
- **Pricing, promotions & catalog (`./pricing`, `./promo`, `./catalog`, `./inventory`):** Integer minor-unit pricing, offer quotes, promotion eligibility, and catalogue contract validation.
- **Payments, fulfillment & shipping (`./payment`, `./fulfillment`, `./shipping`, `./risk`):** Status mapping, tracking progress, current-parcel projection, canonical fact parsers and bounded scheme-retry helpers. `withinSchemeRetryCeiling` checks only its local 15-attempt/30-day bound; the host and provider enforce decline advice and scheme rules.
- **Partners & marketing (`./partners`, `./marketing/research`):** Inquiry and research contracts; see [Compose marketing handlers](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/packages/core/docs/guide/how-to/build/marketing.md) and [offline catalogue extension recipes](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/packages/core/docs/guide/how-to/extend/catalogue-extension.md).
- **Infrastructure contracts (`./outbox`, `./readiness`, `./standard-schema`, `./platform-runtime`):** Pure ports and readiness admission contracts consumed by `@openlup/outbox` and `@openlup/platform`.

## Readiness contract

`./readiness` evaluates inert package contributions against a complete host inventory and bounded schema observation (`checkReadiness`). Only `ready` admits a candidate; `unknown` and `unsatisfied` retain the serving candidate. Readiness helpers never run migrations, lease jobs, or activate modules — the host owns database access, transactions, and admission policy.

- **Catalog registry checks:** Optional `ReadinessInput.catalogRegistry` verifies live product-type references and installed definition digests; missing versions or mismatched digests report `registry_missing_referenced_version`, while incomplete or malformed observations report `unknown`.
- **Grouped PostgreSQL catalog probes:** `buildGroupedPostgresSchemaProbe` and `decodeGroupedPostgresSchemaRows` inspect PostgreSQL table, column, and function shapes in one bound query without performing I/O. See the [grouped PostgreSQL schema probe reference](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/docs/platform/PLATFORM_PACKAGE_REFERENCE.md#core-grouped-postgresql-schema-probe) for shape fields and decoder invariants.

### Module readiness

Selected `./readiness` modules retain independent schema requirements across ordered layers (`kernel`, `rail`, `capability`, `implementation`). See [module contributions, identity, and readiness](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/docs/platform/ARCHITECTURE_AND_EXTENSIONS.md#contributions-seams-and-readiness) for selection, bindings, and diagnostics.

## For AI Coding Agents

`@openlup/core` ships the offline reader guide (`docs/guide/`), `AGENTS.md`, TypeScript sources (`src/`), and the `openlup-context` CLI + MCP server directly inside the npm tarball — no network access required.

### Agent context lookup

Search installed OpenLup documentation, declarations, exports, and changelogs offline from your application root:

```sh
./node_modules/.bin/openlup-context search "subscription renewal"
```

Connect an MCP client over stdio (`search_openlup_context` and `read_openlup_file`):

```json
{
  "mcpServers": {
    "openlup-context": {
      "command": "./node_modules/.bin/openlup-context",
      "args": ["mcp"],
      "cwd": "/path/to/your-application"
    }
  }
}
```

Add `--json` for structured hits (including per-symbol `maturity`), `--code` for a bounded application source scan, or `--package-code` for installed sources and guide links. Search an exact symbol for its public export. See [Core agent context internals](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/docs/platform/DEVELOPMENT_AND_RELEASE.md#core-agent-context-internals) for workspace hoisting, scan limits, and MCP framing rules.

## Upgrading & Compatibility

- **Release channel & provenance:** Published to npm on the `latest` dist-tag with OIDC provenance from annotated release tags (`openlup-core-v<version>`).
- **SemVer & open unions:** Stable subpaths follow the [stable API contract](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/packages/core/docs/guide/reference/stability.md#public-api). Unions and literal sets are open — additions are minor, so consumers must keep a default branch for unknown values.
- **Upgrade the set together:** Pin exact versions and read [CHANGELOG.md](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/packages/core/CHANGELOG.md) and the [Upgrade Guide](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/packages/core/docs/guide/upgrade/README.md) before upgrading.
- **Contributing from source:** See [CONTRIBUTING.md](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/CONTRIBUTING.md) and [Core local verification from source](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/docs/platform/DEVELOPMENT_AND_RELEASE.md#core-local-verification-from-source) for monorepo checks, neutrality scans, and tarball budgets.
