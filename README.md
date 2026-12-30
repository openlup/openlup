<h1 align="center">OpenLup</h1>

<p align="center"><strong>The commerce engine agents build on.</strong><br>
Your coding agent builds the store. Buying agents get honest terms. Subscriptions run themselves.</p>

<p align="center">
<a href="https://www.npmjs.com/package/@openlup/core"><img alt="npm" src="https://img.shields.io/npm/v/@openlup/core?label=npm"></a>
<a href="LICENSE"><img alt="License: Apache-2.0" src="https://img.shields.io/badge/license-Apache--2.0-blue"></a>
<a href="https://github.com/openlup/openlup/actions/workflows/published-tree-ci.yml"><img alt="Published Tree CI" src="https://github.com/openlup/openlup/actions/workflows/published-tree-ci.yml/badge.svg?branch=main"></a>
<a href="packages/core/docs/guide/reference/stability.md#public-api"><img alt="Stable 1.x" src="https://img.shields.io/badge/API-stable%201.x-brightgreen"></a>
<a href="https://nodejs.org"><img alt="Node 24" src="https://img.shields.io/badge/node-24.x-339933"></a>
</p>

<p align="center">
<a href="https://openlup.com">Website</a> ·
<a href="packages/core/docs/guide/README.md">Docs</a> ·
<a href="#quickstart">Quickstart</a> ·
<a href="ROADMAP.md">Roadmap</a> ·
<a href="CONTRIBUTING.md">Contributing</a>
</p>

OpenLup is the commerce engine agents build on. Your agents build the store in
your own code; OpenLup is the commerce knowledge underneath. It ships as
TypeScript packages for Node.js and PostgreSQL. Checkout, catalogue and one-time
orders are in the box, and so are subscriptions, renewals, dunning and payment
recovery. Your application owns its brand, catalogue, policies and integrations;
OpenLup supplies the engine and its contracts, and takes no share of your
revenue.

Shaped by real subscription-commerce work at [Velipet](https://velipet.com/)
and designed for development with AI agents, OpenLup combines explicit domain
boundaries, typed ports and executable contract checks.

**Who it is for.** AI builders who work with coding agents, agencies building for
clients, SaaS products adding commerce, and brands that sell physical products by
subscription: consumables, refills, boxes. The code, the data and the hosting
stay yours. A one-product store that a template already serves well does not need
OpenLup.

## Why OpenLup

**Your coding agent builds the store.** The agent works in your repository, on
your code. `openlup-context` tells it what is installed and which guide matches
that version, and the installed guide ships offline with the packages. When it
gets something wrong, runtime refusals carry stable codes, and the `openlup`
verify and upgrade checks name each finding with its cause, fix and recheck. The
engine's money and delivery rules are proven by database tests, so a fast agent
cannot quietly break them. Providers reach your repository as code you
read and review, from [provider recipes](https://github.com/openlup/recipes).

**Buying agents get honest terms.** The engine gives a customer, or the AI agent
buying for them, one total from the server, and a renewal charges the agreed, frozen terms. A change applies
only at the price it was shown, a retry never becomes a second order, nothing
is charged without consent on record, and cancel, pause, skip and resume are
commands rather than phone calls. Guest checkout has no account wall, and every
refusal is a stable, machine-readable code. Protocol adapters for buying agents
are planned, not shipped; see the [roadmap](ROADMAP.md).

**Subscriptions run themselves.** Renewals charge frozen terms. Failed payments
climb a retry ladder with dunning and recovery links. A late delivery extends
the next cycle instead of stacking parcels. Customers pause, skip, swap and
cancel on their own, and invoices and fulfilment follow the same cycle.

## What is in the box

- **Starter store:** one command creates a store with shop, customer and
  operator panels; one brief file can set its brand and products. A background
  worker runs its recurring jobs, and the bundled database has checked backup and
  restore. It takes test payments only.
- **Subscriptions:** activation, cadence, automatic renewal from frozen terms,
  payment retries, dunning and recovery links, pause, skip, resume and save
  offers, and delivery alignment.
- **Checkout and payments:** server-authoritative quotes, guest checkout,
  prepared payment attempts, verified provider evidence and reconciliation.
- **Fulfilment and invoicing:** paid handoff, fenced dispatch, tracking, stock
  reservations, and invoice issue, correction and reversal.
- **Catalogue, pricing and tax:** governed catalogue publication on native
  PostgreSQL, bundles, promotions, and opt-in tax-inclusive and tax-exclusive paths.
- **Customer self-service:** order and invoice history, and subscription, date,
  item, address and payment-method changes.
- **Agent surfaces:** the `openlup-context` tool (search, upgrade impact,
  doctor, agent-rules sync and an MCP server), `openlup settings` discovery by
  goal, and `openlup recipe` for provider recipes, with experimental read-only
  MCP servers for settings and recipes.
- **Runtime:** transactional outbox, lease-aware scheduled jobs, HTTP and BFF
  dispatch, and the packaged PostgreSQL migration catalogue.

Nothing activates on import: your application selects services and supplies
ports, credentials and policy. The [source map](docs/platform/SOURCE_MAP.md)
lists every domain with its owner and code paths, and the
[maturity reference](packages/core/docs/guide/reference/maturity.md) classifies
each subpath.

## Quickstart

Requires Node >=24.22.1 <25 (pinned 24.24.0) for the starter and source checkout (published `@openlup/*` packages require `>=24.22.1`) and npm 11.21.3.

**Build your own store.** The starter runs as a local demonstration with test
payments and captured email. It is not ready to sell. A live store needs your own
hosting, database, payment, email and legal setup. Read the
[current limits](packages/core/docs/guide/reference/limits.md) and the
[production checklist](packages/core/docs/guide/how-to/operate/production-checklist.md) first.
Do not assemble the store from the packages. From 1.18.0, one command creates
it:

```sh
npx @openlup/platform create my-store
```

It prints how to start the store and the addresses of the shop, the customer
panel and the operator panel. Then
[make it yours](packages/core/docs/guide/how-to/build/customize-the-starter.md).
For 1.17.1 and earlier, use the script below. The demo store has its own lock and
release schedule.

<details>
<summary>Create a store without the command</summary>

You need Git, curl and tar. Check Docker Compose and Buildx before starting the database.

Run the following in a new empty download directory. Choose an exact stable
release in `OPENLUP_VERSION` or leave it unset to try the latest registry
version. The script stops if an input is absent. In that case select
the last complete supported release or wait for its qualification inputs.
Never combine a newer lock with older starter files. Use the
[adoption identity checks](packages/core/docs/guide/start/adopt-from-npm.md#compare-at-first-adoption-and-upgrade)
before trusting downloaded code.

```sh
(
  set -eu
  version=${OPENLUP_VERSION:-$(npm view @openlup/core version)}
  root=https://raw.githubusercontent.com/openlup/openlup/main
  inputs="$root/examples/neutral-store/release-inputs/openlup-core-v$version"
  curl -fsSL "$inputs/manifest.json" -o manifest.json
  curl -fsSL "$inputs/package-lock.json" -o starter-package-lock.json
  revision=$(node -e 'const {commit} = require("./manifest.json")
    if (!/^[a-f0-9]{40}$/.test(commit)) process.exit(1)
    console.log(commit)')
  curl -fsSL "https://github.com/openlup/openlup/archive/$revision.tar.gz" -o source.tar.gz
  tar -xzf source.tar.gz
  node "openlup-$revision/examples/neutral-store/extract.mjs" ../my-store \
    --mode released --set-version "$version" --source-revision "$revision" \
    --manifest manifest.json --lockfile starter-package-lock.json
  cd ../my-store
  npm ci
  ./lifecycle origin
)
```

Open `../my-store`, follow its `AGENTS.md` and run `./lifecycle up --configuration supplements`.

</details>

**Try the demo store.** The [demo store](https://github.com/openlup/demo-store) is a
first-party store built only from the published npm packages. It pins its own
package set, which can trail the latest release. With Docker Compose
available:

```sh
git clone https://github.com/openlup/demo-store.git
cd demo-store
npm ci
./lifecycle up
```

It serves a local, passwordless demonstration at `http://127.0.0.1:4319`, with
subscription and one-time purchases. `./lifecycle down` stops it and keeps the data.

**Add OpenLup to your application.** From your application's root, look up the
published version, then install it at that exact version:

```sh
npm view @openlup/core version
npm install --save-exact @openlup/core@<version>
```

Use the same exact version for every `@openlup/*` package you install. Then
read the installed guide and ask your agent's context tool what is available:

```sh
./node_modules/.bin/openlup-context search "subscription renewal"
```

Continue with [Adopt OpenLup from npm](packages/core/docs/guide/start/adopt-from-npm.md),
the [tutorial](packages/core/docs/guide/start/tutorial.md) and the
[evaluation boundaries](packages/core/docs/guide/reference/limits.md#evaluation-boundaries).
A source checkout is not a supported installation: see the
[install policy](.github/INSTALL_SUPPORT_POLICY.md).

A small taste of the engine, calculating renewal-payment retry times with an
application-supplied policy:

```ts
import { nextRetryAttemptAt } from "@openlup/core/subscription";

const failedAt = "2026-01-10T09:00:00.000Z";
const cadence = { backoffHours: [24, 72] };

nextRetryAttemptAt(failedAt, 1, cadence); // "2026-01-11T09:00:00.000Z"
nextRetryAttemptAt(failedAt, 2, cadence); // "2026-01-13T09:00:00.000Z"
nextRetryAttemptAt(failedAt, 3, cadence); // null: the retry budget is exhausted
```

This calculates a time; it does not schedule work, persist state or charge.
See the [example explanation](packages/core/docs/guide/start/tutorial.md#calculate-a-retry-time).

## How it works

```mermaid
flowchart TB
  agent["Your coding agent"] -->|"changes, checked by openlup-context and refusals"| app
  subgraph app["Your store, in your repository"]
    ui["Offer, bundles, checkout UI, pricing rules"]
    adapters["Provider adapters from recipes"]
  end
  app -->|"stable 1.x API"| engine
  subgraph engine["OpenLup engine, npm packages"]
    core["@openlup/core: contracts and pure engines"]
    platform["@openlup/platform: runtime, services, migrations"]
    outbox["@openlup/outbox: transactional events and jobs"]
  end
  engine --> pg[("PostgreSQL")]
  buyer["Customer or buying agent"] --> app
```

Your code sits on a stable API, and an engine upgrade replaces only the layer
underneath. Browser-shareable contracts stay separate from server execution, and
provider SDKs, environment readers and payload translation stay behind adapters.
Each deployment serves one store. Portable PostgreSQL works without Supabase; the
managed Supabase installation has its own migration history. The reference UI uses
React, Vite and Tailwind CSS, but Core does not require that frontend stack. Read
[architecture and ownership](packages/core/docs/guide/concepts/architecture-and-ownership.md).

## Packages

| Package | Responsibility | Export maturity |
| --- | --- | --- |
| [`@openlup/core`](packages/core/README.md) | Commerce contracts, pure engines and the `openlup-context` agent tool | [Core table](packages/core/docs/guide/start/README.md#openlupcore) |
| [`@openlup/outbox`](packages/outbox/README.md) | Transactional enqueue, at-least-once dispatch and scheduled jobs | [Outbox table](packages/core/docs/guide/start/README.md#openlupoutbox) |
| [`@openlup/platform`](packages/platform/README.md) | Server runtime, optional commerce services and the `openlup` CLI | [Platform table](packages/core/docs/guide/start/README.md#openlupplatform) |

Install every package you use at the same exact version, and upgrade them together.

## Status: stable 1.x

OpenLup 1.0.0 began the stable 1.x line; the current npm package set is 1.26.0
([upgrade notes](packages/core/docs/guide/upgrade/v1-26-0.md),
[all releases](https://github.com/openlup/openlup/releases)). Earlier notes are in the
[upgrade index](packages/core/docs/guide/upgrade/README.md).

In 1.26.0, you can run the starter web service and worker separately
against external PostgreSQL 16. The same image handles one-time installation.
The [Railway](deploy/railway/README.md) and [Render](deploy/render/README.md)
examples show how to configure the services. The starter CLI can back up and restore
an external store.

The [stability reference](packages/core/docs/guide/reference/stability.md#public-api)
owns the compatibility commitment and links to the generated subpath
classifications. The [support window](.github/VERSIONING_AND_EOL.md#support-window)
and [supported installation](.github/INSTALL_SUPPORT_POLICY.md) define what to
rely on: install the published npm packages at one exact version. A source
checkout is for contributors, not a supported installation, and
[nothing in this project carries a service-level agreement](.github/SUPPORT.md).

**Current limits.** Selling live in the United States waits on a legal, tax and
operational pilot gate, and OpenLup makes no legal or tax compliance claim; the
[storefront capability list](packages/core/docs/guide/reference/storefront-capabilities.md)
states what a selling store may need and whether this version supports it. Read
[current limits](packages/core/docs/guide/reference/limits.md) and the
[release evidence boundary](packages/core/docs/guide/reference/stability.md#release-evidence).

**Roadmap.** U.S. market readiness is the current priority, with provider
recipes in active development alongside it. Hostability and agent commerce
(purchases by buyers' AI agents) follow. The [roadmap](ROADMAP.md) carries status
and order, which are plans rather than release commitments.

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

## Documentation

- [Reader guide](packages/core/docs/guide/README.md), [glossary](packages/core/docs/guide/glossary.md) and [upgrades](packages/core/docs/guide/upgrade/README.md).
- [Provider recipes catalog](https://github.com/openlup/recipes) and [provider recipe guide](packages/core/docs/guide/how-to/extend/provider-recipes.md).
- [Platform documentation](docs/platform/README.md) and [source map](docs/platform/SOURCE_MAP.md) for maintainers.
- For agents: start with your application's instructions and the [installed-version guide](packages/core/docs/guide/README.md#instructions-for-agents); platform contributors start with [AGENTS.md](AGENTS.md).

## Community, contributing and security

- [Contributing](CONTRIBUTING.md), [governance](.github/GOVERNANCE.md), [AI contribution policy](.github/AI_CONTRIBUTION_POLICY.md) and [Code of Conduct](CODE_OF_CONDUCT.md).
- [Issue reports](https://github.com/openlup/openlup/issues) and [support](.github/SUPPORT.md).
- [Security reporting](SECURITY.md).

## Source checkout verification

From the selected immutable checkout, use its recorded Node/npm toolchain:

```sh
npm ci
npm run pretest
npm run oss:published-tree -- --policy
npm run oss:published-tree -- --inventory
npm run oss:published-tree -- --typecheck
npm run test:unit
npm test
npm run build
```

For iterative verification of a local branch against `origin/main`, run
`npm run preflight -- --affected` (or `npm run test:unit` for the Docker-free unit suite).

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

## Machine-readable policy inputs

The public tree exposes its [policy registry](config/openlup-policy-registry.json),
[publication catalogue](config/openlup-publication-catalog.json) and
[source-release contract](config/openlup-source-release-contract.json).
These machine-readable inputs let a checkout validate its declared source and
policy boundaries. They are not a release receipt or a support promise.
The [publication completeness policy](.github/PUBLICATION_COMPLETENESS.md)
explains their evidence boundary; the source checks above validate the selected
revision without copying moving gap counts into this page.


## License and openness

OpenLup is licensed under [Apache License 2.0](LICENSE). Everything the project publishes is open: see the [tier policy](.github/TIER_POLICY.md) for the open-core commitment.
