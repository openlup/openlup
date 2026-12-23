# OpenLup Platform Documentation

Status: current maintainer documentation for stable 1.x. See the [stability policy](../../packages/core/docs/guide/reference/stability.md) and [installation support policy](../../.github/INSTALL_SUPPORT_POLICY.md).

OpenLup is the commerce engine agents build on. This index is for maintainers changing it. For installing, composing, extending, operating or upgrading an application, read the [OpenLup reader guide](../../packages/core/docs/guide/README.md).

## Start here

- [Build an application from npm](../../packages/core/docs/guide/start/adopt-from-npm.md) — select versioned packages and keep application-owned policy and composition in your app.
- [Development, diagnostics and preview releases](DEVELOPMENT_AND_RELEASE.md) — local checks, PR/queue/main execution, result interpretation and the source/npm release sequence.

- [Testing — run, place, add and keep tests fast](../../CONTRIBUTING.md#test-scope-and-diagnostics).
- [Platform package reference](PLATFORM_PACKAGE_REFERENCE.md) — longer identity and communications module recipes linked from the package README.
- [Distribution evidence](DISTRIBUTION_EVIDENCE.md) — generated partial outcome projection, package-set BOM and current neutrality limits.
- [HTTP endpoints](HTTP_ENDPOINTS.md) — HTTP addresses, starter actions, host bindings and witnesses.
- [Source map](SOURCE_MAP.md) — every platform domain and source responsibility, with canonical owners and source links.
- [Subscription workflows](SUBSCRIPTION_WORKFLOWS.md) — meaningful internal steps, refusal boundaries and the tests to inspect.
- [Documentation maintenance](DOCUMENTATION.md) — authoring, same-change impact and generated navigation.
- [Agent guide](AGENT_GUIDE.md) — a stable pointer to the root [`AGENTS.md`](../../AGENTS.md) and the reader guide shipped in `@openlup/core`.
- [Architecture and extensions](ARCHITECTURE_AND_EXTENSIONS.md) — module ownership, extension seams, and source-ejection consequences.
- [Data and migrations](DATA_AND_MIGRATIONS.md) — compatibility-first schema evolution and adopter-owned data.
- [Compatible data transfer](migrations/compatible-data-transfer.md) — capture, restore and transfer compatibility.
- [Module catalogues and installed histories](migrations/module-catalogues-and-histories.md) — native catalogue history and package migration projection.
- [Runtime and self-hosting](RUNTIME_AND_SELF_HOSTING.md) — runtime boundaries and the supported installation and self-hosting limits.
- [Canonical contracts](CANONICAL_CONTRACTS.md) — status, idempotency, and provider-boundary rules.

Partner acquisition is available as schemas/types and a PostgreSQL port through
the existing [marketing package entries](PLATFORM_PACKAGE_REFERENCE.md#marketing-contracts).
[Partners](../../src/domains/partners/README.md) owns the pipeline and its data;
source HTTP handlers require host routing and authorization. Customer conversion,
partner privacy export/erasure and hosted qualification are not supplied.

## Implementation plans

Plans and task records are plain Markdown under `plans/`. There is no plan template, generator or Plan Protocol validator; reviewing the record is its acceptance, and limits a plan states are enforced only where a named check runs them.

- [Documentation programme](plans/documentation-programme.md) — one reader guide that stays true for readers and coding agents ([intent](plans/documentation-programme-intent.md), [reconnaissance](plans/documentation-programme-reconnaissance.md)); accepted 2026-11-13, delivered in waves W0–W5.
- [Public delivery workflow](plans/delivery-workflow.md) — shared local obligations, read-only explanation and early neutrality checks; later proof reuse and delivery improvements remain pending.
- [Partner acquisition R1](plans/oss-m18-r1-partner-acquisition.md) — unchanged contribution, frozen witnesses, explicit privacy and later-phase limits.
- [Partner reference delegation R2](plans/oss-m18-r2-reference-delegation.md) — thin source bindings, installed-artifact proof and preserved host behavior.
- [Partner package set S1](plans/oss-m18-s1-0-36-0.md) — coherent 0.36.0 source preparation and publication boundary.
- [Native commerce package set preparation](../../packages/platform/CHANGELOG-HISTORY.md#0370) — coherent 0.37.0 notes; published to npm.
- [Subscription care package set preparation](../../packages/platform/CHANGELOG-HISTORY.md#0380) — coherent 0.38.0 notes; published to npm.
- [Checkout recovery and order operations package set preparation](../../packages/platform/CHANGELOG-HISTORY.md#0390) — coherent 0.39.0 notes; published to npm.
- [Reader guide and ecommerce events package set preparation](../../packages/platform/CHANGELOG-HISTORY.md#0400) — coherent 0.40.0 notes; published to npm.
- [Payment adapter testing kit package set preparation](../../packages/platform/CHANGELOG-HISTORY.md#0410) — coherent 0.41.0 notes; published to npm.
- [Native payments package set preparation](../../packages/platform/CHANGELOG-HISTORY.md#0420) — coherent 0.42.0 notes; published to npm.
- [Native fulfillment and provider profiles package set preparation](../../packages/platform/CHANGELOG-HISTORY.md#0430) — coherent 0.43.0 notes; published to npm.
- [First stable package set preparation](../../packages/platform/CHANGELOG-HISTORY.md#100) — published 1.0.0; [requalified as an npm set without an image](DISTRIBUTION_EVIDENCE.md); superseded by 1.1.0.
- [Starter migration package set preparation](../../packages/core/CHANGELOG-HISTORY.md#110) — published 1.1.0; [first qualified stable npm set and image](DISTRIBUTION_EVIDENCE.md).
- [Fixed one-time offer pricing and starter configuration](../../packages/platform/CHANGELOG-HISTORY.md#120) — published 1.2.0. [qualified stable npm set and image](DISTRIBUTION_EVIDENCE.md).
- [Background Work & Reliability, independent renewals and virtual bundles](../../packages/core/CHANGELOG-HISTORY.md#1140) — published 1.14.0. [Qualification evidence, with the current qualified set first](DISTRIBUTION_EVIDENCE.md).

- [Subscription renewal and dunning](plans/oss-m10-subscriptions-renewal-dunning.md) — frozen obligation ports, graph transaction units, continuity and explicit capability limits.

- [Payments and money truth](plans/oss-m07-payments-money-truth.md) — prepared attempts and neutral adapter contracts; later truth/store/repair work remains pending.

- [Inventory and delivery extraction](plans/oss-m06-stock-reservations-delivery.md) — M06 frozen lanes, inventory imports, SQL projections, inventory/shipping store composition, evidence and pending parity and budgets.
- [Published CI completeness](plans/public-ci-completeness.md) — complete CI observation, preserved required coverage and separate repair work.
- [Autonomous reviewed delivery](plans/autonomous-reviewed-delivery.md) — native review, its evidence and queue admission.
- [Base-move tolerance and pull-request receipts](plans/ci-base-move-and-receipts.md) — the executed CI-parity programme, merge-queue review carry-over, the fork-point review base and the deferred items.
- [Managed pgTAP on plain PostgreSQL](plans/neutral-postgres-pgtap.md) — move of the raw `pgtap` lane from the Supabase CLI to stock PostgreSQL 17 with one managed-compatibility adapter; parity proof, risks and owner decisions ([intent](plans/neutral-postgres-pgtap-intent.md)).

## Release boundary

The topology is one platform monorepo plus separately owned adopter applications.
Source snapshots remain separate from the stable npm line. The
[stability reference](../../packages/core/docs/guide/reference/stability.md) owns
compatibility and first-party consumer evidence; the
[install policy](../../.github/INSTALL_SUPPORT_POLICY.md) names the supported composition.

For contribution rules, read [CONTRIBUTING.md](../../CONTRIBUTING.md). For responsible disclosure and sensitive-material handling, read [SECURITY.md](../../SECURITY.md).

## Write or update a page

Keep current instructions near their existing owner: this index routes readers,
the linked platform pages own their contracts, and the root
[contribution guide](../../CONTRIBUTING.md) owns submission steps. Check code,
declared commands and the relevant release before describing a capability.
Label a page as current guidance, a proposal, or dated history; a historical
procedure must not look executable today. Name the available release or profile
and link its support boundary.

Use the [ownership and maintenance route](DOCUMENTATION.md#ownership) before
creating a page. The [generated source map](SOURCE_MAP.md) is a
projection of existing public inputs. Regenerate it with the same change;
review the authored explanation at the affected owner section.

For a new task-oriented page, copy only the fields that serve its readers:

```text
# <Task or contract>

Status: current guidance | current contract | proposal | historical evidence (<date>)
Audience and purpose: <who needs this, and for what>
Available release/profile and support: <canonical release or policy link; limits>
Prerequisites: <exact tools and safe example inputs>
Steps: <working directory, command, expected result; mark state-changing steps>
Evidence: <code or release used to verify time-sensitive claims, and when>
Limits and recovery: <what this does not prove; refusal or safe retry route>
Owner and next links: <canonical contract, contribution or support page>
```

A reference contract may use its existing structure rather than this task
template. Keep release-specific changes in immutable release notes; correct
published mistakes forward. Update changed active pages with the same public
contribution that changes the behavior they explain. Avoid private project
links, credentials, moving version copies and new duplicate manuals.
