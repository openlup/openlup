# @openlup/platform

The server runtime of OpenLup, the commerce engine agents build on. `@openlup/platform` gives your Node.js and PostgreSQL application the services a recurring-order store needs: checkout, subscriptions with renewals and dunning, payments and recovery, fulfilment, invoicing, catalogue, pricing and tax, and customer self-service, plus HTTP/BFF dispatch, scheduled jobs and a packaged PostgreSQL migration catalogue. Imports never activate services or bind providers; your application owns composition, credentials, routes and policy. Part of the stable 1.x line; the maturity table below states each subpath's commitment.

**Building a new store? Start here.** Do not assemble the store from the packages. From an empty folder, run:

```sh
npx @openlup/platform create my-store
```

It creates a working store with shop, guest checkout, subscriptions, customer panel and operator panel, then prints the command that starts it. Payments and email are simulated until you connect providers. Needs Node >=24.22.1 <25, npm, Git, tar and, to run the store, Docker. See [Customize the starter store](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/packages/core/docs/guide/how-to/build/customize-the-starter.md).

[![Node >=24.22.1](https://img.shields.io/badge/node-%3E%3D24.22.1-339933)](https://nodejs.org)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178C6)](https://www.typescriptlang.org)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue)](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/packages/platform/LICENSE)
[![npm provenance](https://img.shields.io/badge/npm-provenance-CB3837)](https://www.npmjs.com/package/@openlup/platform)

[OpenLup Guide](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/packages/core/docs/guide/README.md) ·
[Deep Module Reference](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/docs/platform/PLATFORM_PACKAGE_REFERENCE.md) ·
[Changelog](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/packages/platform/CHANGELOG.md) ·
[Upgrade Guide](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/packages/core/docs/guide/upgrade/README.md) ·
[Stability Policy](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/packages/core/docs/guide/reference/stability.md#public-api) ·
[Agent Guide](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/packages/platform/AGENTS.md)

## What's new in 1.27.2

Platform keeps its 1.27.1 runtime, exports and SQL; install the matching `@openlup/core@1.27.2` peer. The released starter aligns the Admin OMS operator sign-in form with the 60-second backend cooldown before offering another code, and the Render PostgreSQL 16 guide adds post-ownership schema recovery and external CLI setup.

Read [Upgrading to 1.27.2](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/packages/core/docs/guide/upgrade/v1-27-2.md) before updating a store.

## What's new in 1.27.1

The qualified administrator installer checks public schema ownership and create privileges before migration. Migration errors retain the underlying cause. The starter handles missing group roles on fresh PostgreSQL 16 clusters and waits 60 seconds before offering another sign-in code, matching the server limit.

Read [Upgrading to 1.27.1](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/packages/core/docs/guide/upgrade/v1-27-1.md) before updating a store.

## What's new in 1.27.0

The vanilla starter adds six-digit buyer sign-in and clears stale sessions across tabs. Browser clients can validate checkout commands through the experimental `@openlup/platform/commerce/checkout-contracts` entry. Apply the ordered native migrations through `20261227140020_gross_box_payment.sql` before enabling the optional `grossBoxPayment` binding.

Read [Upgrading to 1.27.0](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/packages/core/docs/guide/upgrade/v1-27-0.md) before updating a store.

## What's new in 1.26.0

Order summaries can show tax separately for tax-exclusive orders. Six-digit customer code verification links the customer principal atomically. Managed invoice corrections require the new Managed migration and matching recovery adapter. Native PostgreSQL has no new forward.

You can now import `toolInputSchema` from `@openlup/platform/operations` without loading the settings server. Existing imports from `@openlup/platform/operations/server` keep working with the same arguments.

Read [Upgrading to 1.26.0](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/packages/core/docs/guide/upgrade/v1-26-0.md) before updating a store.

## What's new in 1.25.0

Apply the native renewal dispatch and capture migration followed by the return condition migration before starting updated services. Keep US tax-exclusive test renewal recovery manual during upgrade. There is no new Managed migration.

Read [Upgrading to 1.25.0](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/packages/core/docs/guide/upgrade/v1-25-0.md) before you upgrade.

## What's new in 1.24.0

Validate your store brief with `openlup brief check brief.json`. Check the commercial profile and requested providers, then use readiness to see which bindings and proofs are missing. Apply the ordered migrations for your PostgreSQL profile before upgrading workers. Keep experimental US test renewal recovery manual.

Read [Upgrading to 1.24.0](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/packages/core/docs/guide/upgrade/v1-24-0.md) before you upgrade.

## What's new in 1.23.0

- **Portable payment-method lifecycle ordering & tombstones:** Orders `payment_method_ref_upsert` updates by provider event timestamp, records detach tombstones on out-of-order revocations, enforces CAS anti-revival guards, emits and scans immediate `subscription.payment_method.revoked` at-risk notices outside the day window while deduplicating across scans, and exposes `"add_payment_method"` CTA on missing subscription payment methods (`AccountActionRequired["cta"]`), backed by native migration `db/platform/migrations/20261227140001_payment_method_lifecycle_ordering_and_tombstones.sql`.
- **Full return approvals.** Apply `20261227140005_return_approval.sql` on native PostgreSQL or `20261227140006_managed_return_approval.sql` on managed PostgreSQL. Full approval reserves the entire share of the returned units. If earlier decisions leave too little, review them before resubmitting. An approval does not issue a refund.
- **Bounded partial return approvals & audited amount corrections:** Enforces bounded partial return approval ceilings (`db/platform/migrations/20261227140003_return_amounts.sql` and managed `20261227140002_managed_return_amounts.sql`) and adds opt-in correction seams (`ReturnAmountCorrectionPort`, `createPostgresReturnAmountCorrectionPort`, `createSupabaseReturnAmountCorrectionPort`, `createAdminReturnCorrectAmountHandler`).
- **Optional PostgreSQL capture review & renewal replay guard:** Adds opt-in `createPostgresCaptureReview` (`db/platform/migrations/20261227140004_capture_review.sql`) for proposing and human-confirming verified full-refund resolutions on late captures for cancelled or expired orders, and requires matching `attemptRef === reference` in `createPostgresProviderRenewalPaymentRecorder` before replaying refused-renewal failure readbacks.

Before upgrading existing deployments, apply the migrations listed under [Upgrading to 1.23.0](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/packages/core/docs/guide/upgrade/v1-23-0.md).

Read [Upgrading to 1.23.0](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/packages/core/docs/guide/upgrade/v1-23-0.md) before you upgrade.

## What's new in 1.22.0

- **Shipping sweep, payment-method lifecycle, & recovery hardening:** Adds bounded `runCarrierTrackingSweep` (`CarrierTrackingPort`), maps inactive stored payment methods to missing-method recovery with expired link reissue and hard-bounce contact tasks, enforces parcel-witness tracking-ref ownership, and fixes post-payment account-link composition.
- **Payments, invoicing, & billing hardening:** Adds optional payment-adapter merchant ID and security-code checks, opt-in zero-paid failure qualification (`requireExplicitZeroPaidOnFailure`), plain-text `TRUE` ingress acknowledgement preservation, normalized PostgREST conflict handling, deterministic 40-char `correctionOid` + allowlist invoice filtering, and pluggable market tax-ID policies.
- **Security, abuse ceilings, & managed forward migrations:** Hardens machine-actor PII masking and fail-closed audits, PostgREST `.or()` escaping, email markdown escaping and `confirm_post` default unsubscribe handling, `CRON_SECRET_PREVIOUS` rotation, analytics URL decoding, `totalUnits <= 500` quote caps, bounded observability queries, plus managed forwards `20261227120000`, `20261227130000`, and `20261227140000` (payment-method ordering/tombstones/retry rebinding/alignment guards, cycle `invoiceBuyerSnapshot`, cumulative return caps, `openlup_mcp_reader` least privilege, active-subscription resource delete guards, and public checkout attempt ceilings).

Before upgrading existing deployments, apply the migrations listed under [Upgrading to 1.22.0](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/packages/core/docs/guide/upgrade/v1-22-0.md).

Read [Upgrading to 1.22.0](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/packages/core/docs/guide/upgrade/v1-22-0.md) before you upgrade.

## What's new in 1.21.0

- **Card-adapter absence search opt-in & renewal progress alerts:** Requires explicit `allowEventuallyConsistentAbsenceSearch: true` opt-in on `@openlup/platform/payments/stripe` reconciliation before exposing `findPaymentByLocalIntent` (defaulting stranded prepared attempts to operator review), and adds `renewal_progress_gaps` observability alerts for overdue unprogressed renewals.
- **Portable & managed subscription pause, renewal, and retry hardening:** Eliminates `LIMIT` starvation in pause reminders and auto-resume (`blockReasons`/`skippedRows`), adds two-lane due renewal ordering with `retry_attempt` and operator-cleared absence re-admission, enforces cycle-wide moved-money and recovery-authority fences in `commerce_payment_control_prepare_provider_attempt`, repairs orphaned failed cycles (`subscription_repair_orphaned_failed_cycles`), preserves frozen cycle snapshots across retries (`subscription_read_cycle_snapshots`), and surfaces prepared retry escalations and `hasScheduledCycle` / `pauseResumePreview` state in account views and starter verification.

Before upgrading existing deployments, apply the migrations listed under [Upgrading to 1.21.0](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/packages/core/docs/guide/upgrade/v1-21-0.md).

Read [Upgrading to 1.21.0](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/packages/core/docs/guide/upgrade/v1-21-0.md) before you upgrade.

## What's new in 1.20.0

- **Reconciled checkout card attachment & verified reversals:** Native PostgreSQL scoped test checkouts can attach the original verified card when signed success arrives after reconciliation, and process signed cumulative refunds and full disputes while keeping direct retries of partial disputes under review.
- **Native OMS cancelled-order contact guard & reduced detail:** Refuses new delivery contact corrections after order cancellation (`order_cancelled`) while keeping `control_plane_v1` order detail readable after prior contact corrections.
- **Managed automatic promotion pre-payment capacity reservation:** Reserves active automatic promotion capacity atomically during managed checkout order-draft creation under canonical lock order, counts reserved holds and canonical customer email aliases in `commerce_promotion_redemption_counts`, releases unconsumed holds cleanly, and preserves `'redeemed'` holds on refunded orders.

Before upgrading existing deployments, apply the migrations listed under [Upgrading to 1.20.0](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/packages/core/docs/guide/upgrade/v1-20-0.md).

Read [Upgrading to 1.20.0](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/packages/core/docs/guide/upgrade/v1-20-0.md) before you upgrade.

## What's new in 1.19.0

- **Node.js `>=24.22.1` minimum (`security-hardening`):** Raises `@openlup/platform` `engines.node` to `>=24.22.1`.
- **Starter creation verification:** Verifies release manifest metadata, lockfile identity, npm registry integrity, tar entry paths and types, and pinned starter digests in `openlup create` before extraction or execution.
- **Newsletter webhook & consent ordering:** Processes newsletter provider webhook events atomically inside `communication_process_newsletter_webhook_event` with event-time chronology, suppression precedence, non-revivability, pre-dispatch suppression checks, and explicit `grantPurposes`/`withdrawPurposes` + `occurredAt` forwarding.
- **Native PostgreSQL subscription & settlement fixes:** Rechecks purchase stock at late settlement (`commerce_settlement_purchase_stock_review`) and separates replacement-parcel delivery alignment from superseded deliveries.
- **Managed PostgreSQL:** Adds dormant `channel.order.ingested` registration, historical/initial paid-order auto-resume narrowing, terminal-cycle late-failure absorption, atomic newsletter webhook permission updates, and human-admin RLS closure with narrowed `public.addresses` privileges.

Before upgrading existing deployments, apply the migrations listed under [Upgrading to 1.19.0](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/packages/core/docs/guide/upgrade/v1-19-0.md).

Read [Upgrading to 1.19.0](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/packages/core/docs/guide/upgrade/v1-19-0.md) before you upgrade.

## What's new in 1.18.0

- **The starter runs by itself:** One background worker renews due subscriptions when renewals are switched on, sends order mail and runs subscription care and checkout recovery. `./lifecycle backup` and `./lifecycle restore` save and restore the bundled database. A new store can start from a store brief.
- **Renewals with a payment provider:** `createPostgresProviderRenewalSettle` (`./subscriptions`) asks the provider about a renewal payment without a final result and records the answer, also with sales tax on top. A proven second payment goes back to the customer when the adapter can refund it. An automatic retry needs the customer's permission and a temporary refusal, and it charges the card only after every earlier payment is cancelled with nothing collected.
- **Refunds and returns:** The operator panel refunds paid orders through the simulator or a card adapter in test mode, also U.S. orders with sales tax. The store then reverses the tax. A received return is paid once, and the buyer gets one mail for every refund that settled.
- **Stock:** Native checkout, replacements and renewals no longer sell a consumed unit again. After that only a confirmed count raises the sellable quantity. **Record stock** in the starter confirms the count.
- **Managed SQL:** A payment event marks an order as paid only with its captured amount.

Before the new packages run, apply the native migrations that the upgrade guide lists on native PostgreSQL, or `20261219231825` and `20261219231834` on managed PostgreSQL.

Read [Upgrading to 1.18.0](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/packages/core/docs/guide/upgrade/v1-18-0.md) before you upgrade.

## What's new in 1.17.1

A new platform schema installs on PostgreSQL 16.16 again. A new installation on another major version is refused before the first migration. There is no new migration or API.

Read [Upgrading to 1.17.1](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/packages/core/docs/guide/upgrade/v1-17-1.md) before you upgrade.

## What's new in 1.17.0

- **Promotions and prices:** `createPostgresPromotionSchedule` (`./promotions`) lets an administrator preview, schedule and withdraw the first-subscription offer or one limited percentage code. Price setup verifies more paid sandbox and test-mode orders. Orders paid through a live provider are not recognised and can block a price for 24 hours.
- **Renewals and delivery:** `readStarterRenewalEstimate` and the opt-in `reconcileDeliverySchedule` (`./subscriptions`) explain the next charge and a renewal that a delivery moved. `recheckDeliverySelection` (`./shipping`) checks a quoted service and pickup point again. Review requests and reorder reminders wait for the last parcel, and renewal-at-risk warnings reach subscriptions beyond the first page.
- **Support, marketing and stores:** Support exceptions can have one owner and one deadline. Newsletter sync checks the current local permission. `compareCommerceConversions` (`./marketing/server`) compares measured sales with settled money. The experimental `checkStoreBrief` (`./lifecycle`) checks a store description offline, and the experimental `createTestEmailSender` sends test-mode email to one approved address.

Apply the 15 native migrations (`20261219231808`–`20261219231824`) before the new packages run.

Read [Upgrading to 1.17.0](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/packages/core/docs/guide/upgrade/v1-17-0.md) before you upgrade.

## What's new in 1.16.0

- **Customer Account & Admin OMS Portals, Mixed USD & Boxed Subscriptions:** Adds persistent sessions, salted HMAC-SHA256 OTP and OIDC PKCE helpers, paginated customer order reads, `commerce_order_notes`, bounded OMS CSV export, physical return receipts, original order refund balance reads, subscription package-edit review, US mixed net/tax-exclusive checkout, net-priced boxes, and independent renewal groups, plus `payment_order_refund_review_orders()` for refund review lists (native migrations `20261207140023`–`20261207140029`, `20261219231500`–`20261219231807`).
- **Lifecycle Reconciliation, Retry Evidence & Standard Webhooks:** Adds `reconcileChanges` and `upcomingCharge` lifecycle message controls, `methodEvidenceRef`, `recovery_reconciliation_required` and named `reconcileReason` retry/recovery guards, promotes `./account-support/read-contracts` and `stockWaitHealth` to **stable**, and adds `v1,<base64>` HMAC-SHA256 support to `verifyStandardWebhookSignature`.
- **Defense-in-Depth SQL, Auth, Egress & Storage Hardening:** Applies additive native and managed SQL security hardening (`20261219090001`, managed `20261219090000` and `20261219220000`), SSRF, redirect and storage guards, native Gmail-aware customer e-mail canonicalization for promotion limits (`20261219231805`), a managed-upgrade preflight, and restored 1.15.0 sign-in, operator-token and redaction behaviour. The Auth send-email hook now refuses a `redirect_to` outside the configured `https` origin; check that origin before upgrading.

Read [Upgrading to 1.16.0](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/packages/core/docs/guide/upgrade/v1-16-0.md) before you upgrade.

## Which `@openlup/*` package do I need?

| Package | Role | Install when you need |
| --- | --- | --- |
| [`@openlup/core`](https://www.npmjs.com/package/@openlup/core) | Pure TypeScript kernels & contracts | I/O-free subscription, bundle, pricing, promotion, fulfilment, readiness and outbox contracts (required peer) |
| [`@openlup/outbox`](https://www.npmjs.com/package/@openlup/outbox) | Transactional PostgreSQL outbox rail | Transactional PostgreSQL event enqueue, at-least-once dispatch, lease-bound schedules, and handler composition |
| [`@openlup/platform`](https://www.npmjs.com/package/@openlup/platform) | Full Node.js & PostgreSQL commerce runtime | Headless checkout, payments, subscriptions, fulfillment, invoicing, promotions, catalog, identity, migrations, and HTTP/BFF server runtime |

## What your store can compose

| Capability | What your application gets | Main subpaths |
| --- | --- | --- |
| Checkout | Server-authoritative quotes, guest checkout, drafts with replay, expiry and recovery links | `./commerce`, `./commerce/server/native-checkout` |
| Subscriptions & renewals | Activation, cadence, automatic renewal from frozen terms, payment retries and dunning, delivery alignment | `./subscriptions` |
| Customer self-service | Order and invoice history; pause, skip, resume, cancel; date, item, address and payment-method changes | `./account-support`, `./identity` |
| Payments | Prepared attempts, verified provider evidence, reconciliation and refund evidence; opt-in provider adapters | `./payments` |
| Fulfilment | Paid handoff, fenced dispatch, tracking, shipping selection and stock reservations | `./fulfillment`, `./shipping`, `./inventory` |
| Invoicing | Issue, correction and reversal workers with owned invoice reads; no fiscal provider is claimed | `./invoicing` |
| Catalogue | Contracts, drafts and governed publication on native PostgreSQL | `./catalog` |
| Pricing, promotions & tax | Quote engine and promotion eligibility; opt-in mixed VAT rates; experimental, opt-in tax-exclusive pricing and a tax calculation port | `./pricing`, `./promotions`, `./tax` |
| Storefront contracts | Stable continuation contracts that resume one purchase across reloads and lost responses, plus a test runner | `./storefront`, `./storefront/testing` |
| Events & jobs | Transactional outbox through [`@openlup/outbox`](https://www.npmjs.com/package/@openlup/outbox), lease-aware scheduled jobs, HTTP and BFF dispatch | `./scheduler`, `./http`, `./bff` |
| Migrations | The complete PostgreSQL 16 catalogue with checksums, installable without a source checkout | `./migrations` |

## Install & Quickstart

Pin exact versions and install `@openlup/core` at the matching version. Node 24.22.1 or newer is required.

```sh
npm install --save-exact @openlup/core @openlup/platform
```

```ts
import { createScheduledJobRegistry } from "@openlup/platform/scheduler";

export const jobs = createScheduledJobRegistry([
  { id: "app-cleanup", schedule: "0 * * * *", run: async () => {} },
]);
```

This CI-compiled example declares a job registry without starting a host; bind a scheduler and implement the job before running it. The `openlup` CLI (`npx openlup --help`) exposes upgrade and diagnosis commands. Declaration maps connect `dist/` declarations to shipped `src/`; JavaScript source maps are not shipped. Read the [Agent Guide](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/packages/platform/AGENTS.md) for subpath maturity and application ownership rules, or start with the [Self-Host Recipe](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/packages/core/docs/guide/how-to/operate/self-host.md).

## Install the portable PostgreSQL schema

`@openlup/platform/migrations` exports `createPlatformPostgresMigrationRunner`, which runs the complete packaged PostgreSQL 16 migration catalogue with canonical ledger paths, SHA-256 verification, and host-admission checks — no source checkout required. Install the optional `pg` peer in your application and call `status()`, `apply({ dryRun: true })`, or `apply()` explicitly.

```ts nocheck
// Fragment: the application supplies directUrl, its direct PostgreSQL connection string.
import { createPlatformPostgresMigrationRunner } from "@openlup/platform/migrations";

const migrations = createPlatformPostgresMigrationRunner({ connectionString: directUrl }, {
  installation: {
    generation: "qualified-admin", roleMode: "installer-managed",
    migrationLogin: "app_migrator", bootstrapLogin: "postgres",
    runtimeLogin: "app_runtime", restoreLogin: "app_restore",
  },
});
await migrations.apply();
const status = await migrations.status();
```

Provision your PostgreSQL 16 host profile first (`qualified-admin` or `qualified-v2`, with `installer-managed` or `operator-provisioned` role mode). Passing an explicit `installation` is required; `legacy` histories cannot be switched in place. See [Database migrations](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/packages/core/docs/guide/upgrade/database-migrations.md#select-the-complete-catalogue) for provisioning and upgrade rules. In a monorepo checkout, regenerate packaged SQL/catalog projections with `checkPlatformMigrationProjection(process.cwd(), true)` from `scripts/packages/platform-migration-projection.ts`.

## Package Surface Maturity

<!-- generated:maturity:platform -->
| Export | Role | Maturity |
| --- | --- | --- |
| `./account-support` | capability | stable |
| `./account-support/contracts` | capability | experimental |
| `./account-support/postgres` | capability | stable |
| `./account-support/read-contracts` | capability | stable |
| `./accounting` | capability | experimental |
| `./accounting/contracts` | capability | experimental |
| `./accounting/testing` | capability | testing |
| `./adapter-kit` | rail | experimental |
| `./bff` | rail | stable |
| `./blob` | rail | stable |
| `./blob/gcs` | rail | experimental |
| `./catalog` | capability | stable |
| `./catalog/contracts` | capability | stable |
| `./catalog/read-contracts` | capability | experimental |
| `./catalog/testing` | capability | testing |
| `./channels` | capability | stable |
| `./channels/contracts` | capability | stable |
| `./channels/server` | capability | stable |
| `./channels/testing` | capability | testing |
| `./commerce` | capability | stable |
| `./commerce/checkout-contracts` | capability | experimental |
| `./commerce/contracts` | capability | stable |
| `./commerce/read-contracts` | capability | experimental |
| `./commerce/server` | capability | stable |
| `./commerce/server/destinations` | capability | stable |
| `./commerce/server/native-checkout` | capability | stable |
| `./commerce/server/postgres` | capability | stable |
| `./communications` | capability | stable |
| `./communications/contracts` | capability | stable |
| `./communications/klaviyo` | capability | experimental |
| `./communications/testing` | capability | testing |
| `./company-identity` | capability | stable |
| `./company-identity/contracts` | capability | stable |
| `./company-identity/server` | capability | stable |
| `./composition` | rail | stable |
| `./data` | rail | stable |
| `./fulfillment` | capability | stable |
| `./fulfillment/contracts` | capability | stable |
| `./fulfillment/native` | capability | stable |
| `./fulfillment/testing` | capability | testing |
| `./http` | rail | stable |
| `./identity` | capability | stable |
| `./identity/contracts` | capability | experimental |
| `./inventory` | capability | stable |
| `./inventory/contracts` | capability | stable |
| `./invoicing` | capability | stable |
| `./invoicing/contracts` | capability | experimental |
| `./invoicing/postgres` | capability | stable |
| `./job-ledger` | rail | stable |
| `./kernel` | rail | stable |
| `./lifecycle` | rail | experimental |
| `./lifecycle/contracts` | rail | experimental |
| `./market-packs` | capability | stable |
| `./marketing` | capability | stable |
| `./marketing/contracts` | capability | stable |
| `./marketing/read-contracts` | capability | experimental |
| `./marketing/server` | capability | stable |
| `./marketing/server/postgres` | capability | stable |
| `./marketing/testing` | capability | testing |
| `./migrations` | rail | stable |
| `./observability` | rail | experimental |
| `./observability/contracts` | rail | experimental |
| `./observability/testing` | rail | testing |
| `./operations` | capability | stable |
| `./operations/contracts` | capability | stable |
| `./operations/server` | capability | stable |
| `./payments` | capability | stable |
| `./payments/contracts` | capability | stable |
| `./payments/read-contracts` | capability | experimental |
| `./payments/testing` | capability | testing |
| `./portability` | rail | experimental |
| `./pricing` | capability | stable |
| `./pricing/browser` | capability | stable |
| `./pricing/contracts` | capability | stable |
| `./pricing/read-contracts` | capability | experimental |
| `./promotions` | capability | stable |
| `./promotions/contracts` | capability | experimental |
| `./recipe-guardrails` | rail | experimental |
| `./risk` | capability | stable |
| `./risk/contracts` | capability | stable |
| `./risk/server` | capability | stable |
| `./scheduler` | rail | stable |
| `./shipping` | capability | stable |
| `./shipping/contracts` | capability | stable |
| `./shipping/testing` | capability | testing |
| `./storefront` | capability | stable |
| `./storefront/testing` | capability | testing |
| `./subscriptions` | capability | stable |
| `./subscriptions/contracts` | capability | stable |
| `./subscriptions/read-contracts` | capability | experimental |
| `./subscriptions/retention` | capability | experimental |
| `./tax` | capability | experimental |
| `./tax/contracts` | capability | experimental |

5 subpaths omitted because their names are provider-specific. Complete list: [package.json](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/packages/platform/package.json) and [Subpath maturity](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/packages/platform/AGENTS.md#subpath-maturity).
<!-- /generated:maturity:platform -->

Stable subpaths follow SemVer from `1.0.0`; experimental and testing exports are excluded. See the generated [maturity reference](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/packages/core/docs/guide/reference/maturity.md) for per-symbol maturity.

## Deep Module Reference

Every domain module's detailed contracts, native PostgreSQL stores, refusal boundaries, and conformance proofs live in the [Platform Package Reference](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/docs/platform/PLATFORM_PACKAGE_REFERENCE.md):

| Domain | Subpaths | Reference |
| --- | --- | --- |
| HTTP, BFF, Scheduler, Blob & Composition | `./http`, `./bff`, `./scheduler`, `./blob`, `./data`, `./composition`, `./kernel` | [HTTP runtime](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/docs/platform/PLATFORM_PACKAGE_REFERENCE.md#http-runtime-and-security-contract), [Scheduled jobs](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/docs/platform/PLATFORM_PACKAGE_REFERENCE.md#scheduled-jobs), [Blob storage](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/docs/platform/PLATFORM_PACKAGE_REFERENCE.md#blob-storage) |
| Checkout & Commerce OMS | `./commerce`, `./commerce/contracts`, `./commerce/server`, `./commerce/server/postgres`, `./commerce/server/native-checkout` | [Commerce contracts](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/docs/platform/PLATFORM_PACKAGE_REFERENCE.md#commerce-contracts) |
| Subscriptions & Renewals | `./subscriptions`, `./subscriptions/contracts` | [Subscription contracts & renewal port](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/docs/platform/PLATFORM_PACKAGE_REFERENCE.md#subscription-contracts-and-renewal-port) |
| Payments & Opt-In Adapters | `./payments`, `./payments/contracts`, `./payments/testing` + opt-in adapters | [Payments prepared attempts](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/docs/platform/PLATFORM_PACKAGE_REFERENCE.md#payments-prepared-attempts) |
| Fulfillment, Shipping & Inventory | `./fulfillment`, `./fulfillment/native`, `./shipping`, `./inventory` | [Shipping](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/docs/platform/PLATFORM_PACKAGE_REFERENCE.md#shipping), [Inventory](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/docs/platform/PLATFORM_PACKAGE_REFERENCE.md#inventory), [Fulfillment](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/packages/core/docs/guide/how-to/build/fulfillment.md) |
| Catalog, Pricing, Promotions & Tax | `./catalog`, `./pricing`, `./pricing/browser`, `./promotions`, `./tax`, `./market-packs` | [Catalog](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/docs/platform/PLATFORM_PACKAGE_REFERENCE.md#catalog), [Pricing](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/docs/platform/PLATFORM_PACKAGE_REFERENCE.md#pricing), [Promotions](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/docs/platform/PLATFORM_PACKAGE_REFERENCE.md#promotions), [Tax](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/docs/platform/PLATFORM_PACKAGE_REFERENCE.md#tax-calculation) |
| Invoicing, Identity & Communications | `./invoicing`, `./invoicing/postgres`, `./identity`, `./communications` | [Invoicing](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/docs/platform/PLATFORM_PACKAGE_REFERENCE.md#invoicing-contracts), [Identity](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/docs/platform/PLATFORM_PACKAGE_REFERENCE.md#identity-import-candidate), [Communications](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/docs/platform/PLATFORM_PACKAGE_REFERENCE.md#communications-import) |
| Account, Operations, Risk & Channels | `./account-support`, `./operations`, `./risk`, `./channels`, `./company-identity` | [Account & support](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/docs/platform/PLATFORM_PACKAGE_REFERENCE.md#account-and-support-contracts), [Operations](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/docs/platform/PLATFORM_PACKAGE_REFERENCE.md#operations-and-diagnostics), [Risk](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/docs/platform/PLATFORM_PACKAGE_REFERENCE.md#risk-controls), [Channels](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/docs/platform/PLATFORM_PACKAGE_REFERENCE.md#channels) |
| Lifecycle, Portability & Storefront | `./lifecycle`, `./portability`, `./storefront`, `./storefront/testing` | [Storefront continuation](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/docs/platform/PLATFORM_PACKAGE_REFERENCE.md#storefront-continuation-contracts), [Application file upgrades](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/packages/core/docs/guide/upgrade/application-files.md) |

## Scheduled jobs

`./scheduler` provides transport-neutral `ScheduledJob` declarations, `createScheduledJobRegistry`, lease-aware runners, per-job PostgreSQL advisory locks, and constant-time `CRON_SECRET` bearer verification. The application binds a scheduler, implements effects, and owns host shutdown and external executor fencing. See [Scheduled jobs reference](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/docs/platform/PLATFORM_PACKAGE_REFERENCE.md#scheduled-jobs) for lock semantics and shutdown bounds.

## Provider wiring recipes

For transactional email, email provider setup, marketing automation and ecommerce events, start
with these offline examples from the application root. Save each complete
TypeScript block as a separate `.mts` file and run it with Node 24. The examples
use the installed package exports, synthetic data and injected HTTP only.

The captured delivery and protocol observation recipe is in
[Architecture and extensions](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/docs/platform/ARCHITECTURE_AND_EXTENSIONS.md#captured-delivery-and-protocol-observations);
it is not shipped in this package.

### Unqualified marketing integration

A host issues an opaque subject reference backed by its current subject
registry. The type assertion below is the host's explicit TypeScript branding
boundary; it grants no authorization. Never derive that reference from an
email or treat a serialized branded string as trusted evidence.

```ts
import assert from "node:assert/strict";
import type { SyncRequest } from "@openlup/platform/communications/contracts";
import { createKlaviyoMarketingAdapter } from "@openlup/platform/communications/klaviyo";

const binding = { account: "synthetic", environment: "local",
  namespace: "example", mappingVersion: "1" };
const audience = { kind: "account-wide" } as const;
const subjectReference = "subject:example" as SyncRequest["subjectReference"];
const subject = { binding, subjectReference, generation: 1, erased: false,
  email: "reader@example.invalid", externalReference: "local:example",
  ownedFields: [], ownedProperties: [] };
const values = new Map<string, string>();
let httpCalls = 0, credentialReads = 0, writes = 0;
const adapter = createKlaviyoMarketingAdapter({
  binding, audience,
  subjectMapper: reference => reference === subjectReference ? subject : undefined,
  resolveCredential: () => { credentialReads++; return undefined; },
  authorizations: new Map(), localEvidence: new Map(),
  storage: {
    availability: { account: binding.account, environment: binding.environment,
      busy: false, quarantined: true },
    get: async key => values.get(key) ?? null,
    compareAndSwap: async (key, expected, next) => {
      writes++;
      if ((values.get(key) ?? null) !== expected) return false;
      values.set(key, next); return true;
    },
  },
  fetch: async () => { httpCalls++; throw new Error("Unexpected HTTP"); },
  // Deliberately omit verification: no account qualification is claimed.
});
const result = await adapter.consent.read({
  binding, audience, subjectReference, requestId: "read:example", generation: 1,
  deadlineMs: Date.now() + 60000, authorizationReference: "unissued:example",
  operation: "consent.read", payload: {},
});
assert.equal(adapter.capabilities.operations["consent.read"].state, "verification_pending");
assert.equal(result.kind, "refused");
if (result.kind === "refused") assert.equal(result.reason, "verification_pending");
assert.deepEqual({ httpCalls, credentialReads, writes },
  { httpCalls: 0, credentialReads: 0, writes: 0 });
console.log({ result, httpCalls, credentialReads, writes });
```

### Retained ecommerce events with a fake endpoint

This separate fixture qualifies only its injected endpoint, which simulates
deduplication by existing profile, metric and source identity. It creates no
profile, sends no live request and proves no provider account qualification.

```ts
import assert from "node:assert/strict";
import type { EcommerceEventExportRequest } from "@openlup/platform/communications/contracts";
import { createKlaviyoMarketingAdapter } from "@openlup/platform/communications/klaviyo";
import { currencyExponent } from "@openlup/platform/market-packs";

const binding = Object.freeze({ account: "fake-account", environment: "local",
  namespace: "fake-events", mappingVersion: "ecommerce-v1" });
const subject = { binding, subjectReference: "subject:example", generation: 1,
  erased: false, id: "existing-profile-1", email: "reader@example.invalid",
  externalReference: "local:example", ownedFields: [], ownedProperties: [] };
const request = Object.freeze<EcommerceEventExportRequest>({
  binding, subjectReference: subject.subjectReference, profileId: subject.id,
  generation: subject.generation, authorityReference: "local-authority:example",
  classification: "live", currencyExponent: currencyExponent("JPY"),
  currencyExponentSource: "market-packs.currencyExponent:JPY",
  event: { schemaVersion: 1, sourceId: "paid:example", sourceType: "order.paid",
    occurredAt: "2026-01-01T00:00:30.000Z",
    subject: { clientId: "00000000-0000-4000-8000-000000000001" },
    data: { orderId: "00000000-0000-4000-8000-000000000002",
      settlementIntentId: "00000000-0000-4000-8000-000000000003",
      purchaseKind: "one_time", amountMinor: 1000, currency: "JPY",
      lines: [{ sku: "example-sku", quantity: 1, amountMinor: 1000 }] } },
});
assert.equal(request.currencyExponent, 0);
const retainedDuty = JSON.stringify(request);
let currentAuthority = true, attempts = 0;
let clock = Date.parse("2026-01-01T00:01:00.000Z");
const values = new Map<string, string>(), fakeEffects = new Set<string>();
const adapter = createKlaviyoMarketingAdapter({
  binding, audience: { kind: "account-wide" }, now: () => clock,
  subjectMapper: reference => reference === subject.subjectReference ? subject : undefined,
  resolveCredential: () => ({ binding, key: "synthetic-not-a-real-key" }),
  authorizations: new Map(), localEvidence: new Map(),
  storage: {
    // Fresh empty fake fixture only; a real restart requires quarantined recovery.
    availability: { account: binding.account, environment: binding.environment,
      busy: false, quarantined: false },
    get: async key => values.get(key) ?? null,
    compareAndSwap: async (key, expected, next) => {
      if ((values.get(key) ?? null) !== expected) return false;
      values.set(key, next); return true;
    },
  },
  events: {
    liveSinceMs: Date.parse("2026-01-01T00:00:00.000Z"),
    authorize: candidate => currentAuthority && JSON.stringify(candidate) === retainedDuty,
    // Evidence belongs exclusively to the fake endpoint below. Never copy to a live account.
    verification: { binding, revision: "2026-07-15", evidenceReference: "fake-endpoint-only",
      scopes: ["events:write"], sourceTypes: ["order.paid"],
      accountEffectsVerified: true, messageOwnershipVerified: true },
  },
  fetch: async (url, init) => {
    assert.equal(url, "https://a.klaviyo.com/api/events");
    assert.equal(init?.method, "POST");
    const { data: { attributes } } = JSON.parse(String(init?.body)) as {
      data: { attributes: { profile: { data: { id: string } };
        metric: { data: { attributes: { name: string } } }; unique_id: string;
        value: number; value_currency: string } } };
    assert.equal(attributes.value, 1000);
    assert.equal(attributes.value_currency, "JPY");
    attempts++;
    const identity = [attributes.profile.data.id,
      attributes.metric.data.attributes.name, attributes.unique_id];
    assert.deepEqual(identity, [subject.id, "Placed Order", request.event.sourceId]);
    fakeEffects.add(JSON.stringify(identity));
    return new Response(null, { status: 202 });
  },
});
assert.equal((await adapter.events.exportEvent(request)).kind, "accepted");
clock += 1000;
assert.equal((await adapter.events.exportEvent(request)).kind, "accepted");
assert.deepEqual({ attempts, fakeEffects: fakeEffects.size }, { attempts: 2, fakeEffects: 1 });
currentAuthority = false;
assert.deepEqual(await adapter.events.exportEvent(request), { kind: "refused", reason: "restricted" });
assert.equal(attempts, 2);
console.log({ attempts, fakeEffects: fakeEffects.size, acceptance: "not ingestion evidence" });
```

For native PostgreSQL projection, outbox handlers, and operator reconciliation, see [Communications import](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/docs/platform/PLATFORM_PACKAGE_REFERENCE.md#communications-import).

## For AI Coding Agents

`@openlup/core` ships the offline `openlup-context` CLI and MCP server, which index `@openlup/platform`'s installed `AGENTS.md`, `README.md`, declarations, exports, and `CHANGELOG.md` alongside the reader guide:

```sh
./node_modules/.bin/openlup-context search "createNodeHttpRuntime"
```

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

See [Agent context lookup](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/packages/core/README.md#agent-context-lookup) for CLI flags and MCP tool usage; your application's `AGENTS.md` governs.

## Upgrading & Compatibility

- **Release channel & provenance:** Published to npm on the `latest` dist-tag with OIDC provenance from annotated release tags (`openlup-platform-v<version>`).
- **Optional peers:** Install `pg` (and `@types/pg`) only when using PostgreSQL adapters or migrations, `@aws-sdk/client-s3` only when using S3-compatible blob storage, and `@aws-sdk/s3-request-presigner` only when minting presigned S3 read or upload URLs.
- **SemVer & open unions:** Stable subpaths follow the [stable API contract](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/packages/core/docs/guide/reference/stability.md#public-api). Unions and literal sets are open — additions are minor, so consumers must keep a default branch for unknown values.
- **Upgrade the set together:** Pin exact versions and read [CHANGELOG.md](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/packages/platform/CHANGELOG.md), the [Upgrade Guide](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/packages/core/docs/guide/upgrade/README.md), and [Application-file upgrades](https://github.com/openlup/openlup/blob/openlup-core-v1.27.2/packages/core/docs/guide/upgrade/application-files.md) before upgrading.
