# Customer Account Portal E2E Plan

Status: Implemented (PR #1730, merge commit 46648af89, 2026-12-18; FE hardening follow-up in feat/portals-fe-hardening)
Date: 2026-12-14
Scope: End-to-end generic Customer Account Portal across database/migrations, backend handlers, starter contracts & host bindings, `@openlup/platform` packages, shared auth/OTP/social seams, React storefront UI, Agent-DX, and E2E verification.
Baseline: `1.13.0` neutral OpenLup repository.

## Strategic Alignment

- **80/20 Commerce Completeness**: Deliver a turnkey customer self-service workspace out of the box (orders, invoices, timeline, subscriptions with frequency/next-date/cadence adjustments, paused/dunning/payment-repair recovery, delivery alignment & confirmation, addresses, saved payment methods, consent & DSAR privacy, 6-digit OTP sign-in, and OIDC/social login seam) using strictly domain-neutral terminology.
- **Zero Ejection Customization**: Adopters swap copy (`copy` / `@openlup/platform/communications`), styling (CSS custom properties in `owned/theme.css`), and extra UI blocks via a typed `accountExtensions` slot registry (`extensions.ts`), leaving `_managed/` cleanly updatable across `@openlup/platform` upgrades.
- **Single-Source Auth & Session Foundation**: This plan owns **Wave 0** (DB-backed sessions, salted HMAC-SHA256 6-digit OTP, OIDC PKCE provider seam, and capability flags) consumed identically by both `/account` and the [Admin OMS and Operations Portal](admin-oms-and-operations-portal.md).

## Target Architecture & Key Simplifications

1. **Deduplicated Wave 0**: Session persistence, salted OTP hashing/verification, OIDC PKCE callback seam, and capability reporting live once in Wave 0 rather than splitting customer vs. admin auth migrations.
2. **Minimal Public `@openlup/platform` Surface**: Only `createSubscriptionEditSession` (`@experimental`) and `createCareWriteTracker` are promoted to `@openlup/platform/storefront` (`packages/platform/src/storefront/index.ts`). Order recovery routing (`resolveOrderRecoveryRoute`) and storefront-local UI hooks stay inside the neutral starter's `shared/account-client.ts` rather than adding speculative cross-package exports.
3. **Zero New Runtime Dependencies**: Customer `/account` UI continues using Preact/React JSX inside the storefront fixture blocks (`examples/storefront-fixture-ui/blocks/src/account.tsx` & `auth.tsx`) with CSS custom properties mapped cleanly to `owned/theme.css`.
4. **Pagination & Query Hygiene at Scale**: `account.orders` moves from a hardcoded `30`-row slice to cursor/offset pagination (`limit`, `cursor`) using batched (`ANY($1::uuid[])`) list queries, reserving expensive `readCustomerOrderDetail` joins strictly for single-order expansion (`orderRef`).

## Wave 0: Shared Auth, Session, and Capability Foundation

Owned here and referenced by [Admin OMS and Operations Portal](admin-oms-and-operations-portal.md#phase-0-wave-0-reuse-and-db-notes-rail):

### W0.1 Single Forward Migration (`platform_sessions` + OTP Hardening)
Author one additive forward migration in `packages/platform/sql/` following [Data and migrations](../DATA_AND_MIGRATIONS.md):
- **`public.platform_sessions`**:
  - Columns: `session_id text PRIMARY KEY`, `actor_kind text NOT NULL CHECK (actor_kind IN ('customer', 'operator'))`, `principal_id text NOT NULL`, `role text NULL`, `auth_method text NOT NULL`, `csrf_token text NOT NULL`, `expires_at timestamptz NOT NULL`, `revoked_at timestamptz NULL`, `created_at timestamptz NOT NULL DEFAULT now()`.
  - Indexes: `(principal_id, revoked_at)` for instant bulk revocation; `(expires_at)` for sweep pruning.
- **Salted HMAC-SHA256 6-Digit OTP (`public.operator_identity_challenges` & customer OTP store)**:
  - Extend [operator challenges migration](../../../packages/platform/sql/20261018180000_identity_operator_challenges.sql) (and align customer OTP challenge records in the same migration) so 6-digit codes are **never** stored as bare unsalted SHA-256 digests (trivial 1M brute-force on DB read).
  - Store `otp_code_hash text NOT NULL` = `HMAC-SHA256(server_otp_hmac_secret, salt || ':' || code_6d)`, `otp_salt text NOT NULL`, `attempts integer NOT NULL DEFAULT 0`, `max_attempts integer NOT NULL DEFAULT 5`, `expires_at timestamptz NOT NULL` (10-minute TTL), `consumed_at timestamptz NULL`.
  - Verification updates `attempts = attempts + 1` atomically in SQL (`WHERE consumed_at IS NULL AND expires_at > now() AND attempts < max_attempts`) and compares in constant time (`crypto.timingSafeEqual`).

### W0.2 Pluggable `SessionStore`, Principal Revocation & CHIPS Cookie Support
- Refactor `examples/neutral-store/host/sessions.ts` (`createSessions`, currently an in-memory `Map` capped at `1000` with `starter_session_capacity_exceeded`) behind a `SessionStore` port:
  - Keep `MemorySessionStore` as the offline/fixture default (raising or evicting LRU cleanly in fixture mode, documenting the `1000` limit in [limits.md](../../../packages/core/docs/guide/reference/limits.md)).
  - Add `PostgresSessionStore` backed by `public.platform_sessions` for production/multi-instance Cloud deployments.
  - Add `SessionStore.revokeByPrincipal(principalId: string): Promise<void>` and invoke it immediately from `customer_support_correct_email_v1` and `operator.adminRemove` so email changes and deprovisioned operators lose active sessions synchronously.
- Honor `SessionCookieOptions.partitioned` (CHIPS) on session cookies when running in embedded/sandboxed preview frames (required by Chrome third-party cookie restrictions and AI Builder live previews), alongside existing `HttpOnly`, `SameSite=Lax`, and `Secure` rules.

### W0.3 Shared Capabilities Manifest & Auth Provider Seam (`/api/configuration`)
- Extend `/api/configuration` (`application.status` / fixture runtime) with a declarative `capabilities` block:
  - `account`: `{ paymentMethods, invoices, consentHistory, privacyDsar, deliveryAlignment, subscriptions }`
  - `auth`: `{ customerOtp, operatorOtp, socialProviders: Array<{ id: string; label: string; kind: 'oidc' | 'oauth2'; flow: 'pkce' }> }`
- Add an **Auth Provider Seam** (`authProviderRoutes` in host composition / `@openlup/platform/identity`):
  - Generic OIDC Authorization Code + **PKCE** (`S256`) routes (`/api/auth/oauth/:provider/start` and `/api/auth/oauth/:provider/callback`) using `packages/platform/src/identity/contracts/oidc.ts`.
  - **Mandatory Security Invariants**:
    1. Store `state`, `nonce`, and PKCE `code_verifier` in short-lived (5-minute TTL) `HttpOnly; SameSite=Lax; Path=/api/auth/oauth` signed cookies; reject mismatched or missing cookies before token exchange.
    2. Enforce strict redirect-URI allowlisting against host origin policy (`examples/neutral-store/host/origin-policy.ts`), blocking open redirects on `?next=`.
    3. Gate automatic account linking on `email_verified === true` through `emailTrustPolicy` before invoking `postgresAccountLinkStore`; reject unverified claims with an actionable refusal code (`oauth_email_unverified`).
  - **Passwordless 6-Digit OTP Endpoints**:
    - Customer: `POST /api/auth/customer/otp/request` and `POST /api/auth/customer/otp/verify` (backed by [customerVerifyOtpHandler](../../../packages/platform/src/identity/customerVerifyOtpHandler.ts) and transactional email port in `@openlup/platform/communications`).
    - Operator: `POST /api/auth/operator/otp/request` and `POST /api/auth/operator/otp/verify` (backed by [operatorSession](../../../packages/platform/src/identity/operatorSession.ts) + `operator_identity_challenges`).
    - Both enforce per-email + per-IP rate limiting (sliding window, returning `429 retry_after`) and uniform timing-padded `202 Accepted` on `request` so account existence cannot be enumerated.

## Wave 1: Platform Backend, Starter Contracts & Host Bindings

### W1.1 Customer Order History Pagination & Batched Detail Reads
- Upgrade [postgresOrderHistory.ts](../../../packages/platform/src/account-support/postgresOrderHistory.ts):
  - Replace the hardcoded `30`-row slice with `{ limit?: number; cursor?: string }` (default `20`, max `50`), returning `{ items, nextCursor, totalCount }`.
  - Ensure `listCustomerOrders` fetches order summaries, shipment summaries, and hold badges using batched `ANY($1::uuid[])` SQL queries (zero N+1 per-order queries).
  - Reserve `readCustomerOrderDetail(orderRef)` strictly for single-order expansion in the UI (`account.orderDetail` operation), including item breakdown, parcel tracking timeline, invoice reference, and `paidActivationGaps` projection (so subscription activation lag is immediately diagnosable).

### W1.2 Complete Account Operations & Schemas (`examples/neutral-store/shared/`)
Extend [account-operation-schemas.ts](../../../examples/neutral-store/shared/account-operation-schemas.ts), [operation-types.ts](../../../examples/neutral-store/shared/operation-types.ts), [account-client.ts](../../../examples/neutral-store/shared/account-client.ts), and [limits.ts](../../../examples/neutral-store/shared/limits.ts):
- **`account.orders`**: Add optional `limit`, `cursor`, and `statusFilter`.
- **`account.orderDetail`**: Fetch full single-order detail, shipment tracking hops, and `paidActivationGaps` on row expansion.
- **`account.paymentMethods` & `account.paymentMethodSetup`**: List saved masked payment methods (`brand`, `last4`, `expMonth`, `expYear`, `isDefault`) and start setup-intent / tokenization flow through existing payment port without exposing provider SDKs to the browser.
- **`account.deliveryAlignmentConfirm`**: Expose customer-safe confirmation of replacement arrival only when delivered, strictly preserving the monotonic subscription clamp invariant (`never stack deliveries or move a cycle earlier` and never confirm an undelivered replacement).
- **`resolveOrderRecoveryRoute(order)`**: Keep inside `shared/account-client.ts` to deterministically map `awaiting_payment` / `dunning_retry` / `payment_failed` states to `/repair-payment` with preserved `?orderRef=`.

### W1.3 Storefront Hooks & Host Fixture Actions
- In [packages/platform/src/storefront/index.ts](../../../packages/platform/src/storefront/index.ts):
  - Export `createSubscriptionEditSession` (annotated `@experimental`) — encapsulates dirty-state tracking across frequency/interval, next charge date, quantity/variant edits, optimistic preview, and discard guards.
  - Export `createCareWriteTracker` — tracks in-flight mutation keys (`subId:action`) so parallel clicks on skip/pause/resume/cancel or address save cannot double-submit.
- Update [host/native-composition.ts](../../../examples/neutral-store/host/native-composition.ts), [host/fixture-actions.ts](../../../examples/neutral-store/host/fixture-actions.ts), and [host/fixture-states.ts](../../../examples/neutral-store/host/fixture-states.ts) so every newly exposed read/write operation (payment methods, pagination, OTP verify, delivery alignment, privacy DSAR, paid activation gaps) resolves cleanly in both live Postgres mode and zero-DB fixture mode.
- Update [guide/reference/limits.md](../../../packages/core/docs/guide/reference/limits.md) and [guide/how-to/build/account-and-support.md](../../../packages/core/docs/guide/how-to/build/account-and-support.md) with accurate capability flags, OTP rate limits, and fixture refusal codes.

## Wave 2: Neutral React Account Portal UI & Agent-DX

### W2.1 `AccountShell` & 7 Neutral Tabs (`examples/storefront-fixture-ui/blocks/src/account.tsx`)
Bring fixture UI parity with [AccountShell.tsx](../../../src/pages/account/v2/AccountShell.tsx) without any domain-specific copy or types:
1. **Overview**: Active subscription count, upcoming charge date, paused/attention banner (linking directly to recovery modals or `/repair-payment`), and quick links.
2. **Subscriptions**: Card list per subscription with status pill, interval/cadence badge, next billing date, line items, and full action toolbar backed by `createCareWriteTracker`.
3. **Orders**: Paginated order history ("Load more" via `nextCursor`), status/tracking pill, single-row accordion/sheet expansion triggering `account.orderDetail`, tracking timeline, `paidActivationGaps` notice if applicable, and printable invoice action.
4. **Payment Methods**: Saved methods list, default badge, "Add payment method" setup flow (gated smoothly when `capabilities.account.paymentMethods` is false in offline fixture mode), and dunning recovery shortcut (`payment-repair.tsx`).
5. **Addresses**: Delivery & billing address book with add/edit/delete/default actions and inline validation.
6. **Consent & Privacy**: Marketing/transactional consent toggles with timestamped audit history, data export request (DSAR), and account erasure request workflow.
7. **Support & Profile**: Profile email/name view (showing OIDC linked badges when present) + support ticket/issue submission linked to order/subscription references.

### W2.2 7 Interactive Modals & Action Dialogs
Implement accessible (`role="dialog"`, focus trap, `Escape` close, deterministic `StorefrontAnchor`) modals covering the complete customer lifecycle:
1. **Pause / Resume Subscription** (reason + optional resume date).
2. **Cancel Subscription** (retention step + reason capture + effective end date).
3. **Change Cadence / Next Billing Date** (`createSubscriptionEditSession` preview).
4. **Modify Subscription Items / Quantity** (`createSubscriptionEditSession` diff summary + totals recalculation).
5. **Delivery Alignment & Replacement Confirmation** (strictly disabled until carrier/delivery state permits; warns on monotonic cycle extension).
6. **Invoice & Order Timeline Detail** (loads `account.orderDetail` lazily on open).
7. **Add Payment Method / Repair Dunning Payment** (bridges smoothly to [payment-repair.tsx](../../../examples/storefront-fixture-ui/blocks/src/payment-repair.tsx)).

### W2.3 Auth UI Upgrade (`examples/storefront-fixture-ui/blocks/src/auth.tsx`)
- Replace/augment magic-link-only UI with **Passwordless 6-Digit OTP**:
  - Step 1: Email input -> calls `/api/auth/customer/otp/request`.
  - Step 2: Accessible 6-digit code input (`inputMode="numeric"`, `autoComplete="one-time-code"`) + cooldown retry timer -> calls `/api/auth/customer/otp/verify`.
- Render **Social / OIDC Login Buttons** dynamically from `/api/configuration` `capabilities.auth.socialProviders` (`GET /api/auth/oauth/:provider/start?next=...`). When `socialProviders` is empty, render zero dead social buttons so offline starters stay 100% honest.

### W2.4 Zero-Ejection Extension Registry & Agent-DX Polish
- **Typed Extension Registry (`extensions.ts`)**: Expose `AccountPortalExtensions` accepting `extraTabs`, `overviewBanners`, `subscriptionCardFooter`, and `orderDetailSections` rendered cleanly inside `AccountShell` without touching `_managed/` files.
- **Neutral Copy & CSS Tokens**: Pull all customer labels through neutral i18n keys (`@openlup/platform/communications/contracts/render`) and bind colors, radii, and spacing to CSS custom properties in `owned/theme.css`.
- **Fixture State Matrix**: Add deterministic fixture states (`account_empty`, `account_active`, `account_dunning`, `account_activation_gap`, `account_otp_challenge`, `account_social_linked`) in [fixture-states.ts](../../../examples/neutral-store/host/fixture-states.ts), [states-sheet.ts](../../../examples/neutral-store/browser/states-sheet.ts), and [storefrontGuardrails.ts](../../../packages/platform/src/lifecycle/storefrontGuardrails.ts) anchor coverage (`packages/platform/src/storefront/anchor.ts`).
- **Skeleton Extract Sync**: Ensure [skeleton-extract.mjs](../../../examples/neutral-store/skeleton-extract.mjs) (`operatorOnlyClientMain` and `retiredVanillaShopperPages` rules) cleanly exports the updated blocks and extension registry into starter builds.

## Verification & Quality Gates

Run in full before claiming completion:
1. **Static & Boundary Hygiene**:
   - `npx --no -- ast-grep scan --error=no-suppress-all --error=unused-suppression`
   - `npm run lint`
   - Neutrality grep check ensuring zero product-vertical, domain-vertical, or downstream brand identifiers in source/contracts/fixtures.
2. **Unit & Contract Tests**:
   - `node examples/neutral-store/client-unit.mjs` (extending tests for `createSubscriptionEditSession`, `createCareWriteTracker`, `resolveOrderRecoveryRoute`, cursor pagination, salted OTP HMAC verification & lockout, and OIDC PKCE state/nonce/email_verified enforcement).
   - Vitest/Node tests for `PostgresSessionStore` (`revokeByPrincipal` + `partitioned` flag) and `postgresOrderHistory` cursor pagination.
3. **E2E Browser Verification**:
   - Playwright suite (`examples/neutral-store/browser/storefront-runner.spec.ts`) covering: 6-digit OTP request/verify (including invalid-code attempt decrement & lockout), dynamic OIDC button rendering & PKCE mock callback, all 7 `/account` tabs, all 7 modals, paginated order expansion, privacy consent toggle, and CSS token override verification via `states:sheet`.
   - Confirm `packages/platform/release-gates.json` and `packages/platform/settings-catalog.json` invariants remain green.

## Compatibility & Rollback

- **Additive Schema & API**: `public.platform_sessions` and salted OTP columns are strictly additive; `MemorySessionStore` remains valid when no Postgres pool is injected (offline/fixture mode).
- **Capabilities Flagging**: Missing payment/invoice adapters degrade cleanly via `/api/configuration` flags rather than runtime errors.
- **Rollback**: Reverting frontend blocks falls back cleanly to prior tabs while leaving `platform_sessions` table safely unused.

## Delivery Status & Follow-Up Alignment

- **Delivered in PR #1730 (`46648af89`)**:
  - **Wave 0**: `public.platform_sessions` (`20261207140024_platform_sessions_and_otp.sql`), salted HMAC-SHA256 6-digit OTP challenges, OIDC PKCE routes (`/api/auth/oauth/:provider/start|callback`), `/api/config` `capabilities` manifest, `SessionStore.revokeByPrincipal`, and CHIPS `partitioned` cookies.
  - **Wave 1**: `postgresOrderHistory` cursor pagination and batched detail queries, `account.orderDetail`, `account.paymentMethods`, `account.deliveryAlignmentConfirm`, `@openlup/platform/storefront` helpers (`createSubscriptionEditSession`, `createCareWriteTracker`), and `resolveOrderRecoveryRoute`.
  - **Wave 2**: 7-tab neutral `AccountShell`, 7 interactive modals, OTP + dynamic OIDC `auth.tsx`, typed `AccountPortalExtensions` (`extensions.ts`), and synchronized `examples/neutral-store/templates/owned-client`.
- **Compatibility Note**: `@openlup/platform/storefront/testing` `storefrontFixtureStates` remains unchanged to avoid unnecessary public npm contract churn; end-to-end Customer Account and Admin scenarios run in `examples/neutral-store/browser/fixture-mode.spec.ts`.
- **FE Hardening Follow-Up (`feat/portals-fe-hardening`)**: Stale-response guard in `openOrderModal`, full modal focus-trap and focus restoration in `AccountActionModal`, client bundle-isolation guardrail test, and OTP lockout / OIDC refusal browser E2E assertions.

## Prerequisites Outside This Plan (AI Commerce Builder & OpenLup Cloud)

The following capabilities exceed Customer Portal scope and are tracked as separate platform milestones required before launching **AI Commerce Builder** and **OpenLup Cloud**:
- **Strict `owned/theme.css` Token Contract & Semantic HTML Contract (AI Builder)**: Explicit CSS custom property schema (`--ol-*`) and immutable layout landmark spec so LLM agents re-theme visually without mutating `_managed/` JSX.
- **Headless Store Creation & Catalog/Seed Provisioner (AI Builder)**: Non-interactive CLI (`openlup init --from-spec <json>`) seeding catalogs, plans, and theme tokens programmatically (replacing hardcoded demo seeds).
- **Ephemeral Preview & Automated Visual Self-Critique Harness (AI Builder)**: Per-project sandboxed `dev:fixture` + `states:sheet` screenshot capture and `--target-url` publish verification.
- **Live-Money Qualification Receipts & Fleet Upgrade Orchestrator (Cloud)**: Verified production receipts for payment/fulfillment providers (beyond offline/fake adapters), managed tenant DB provisioning (`migration:sync` / dual install+runtime Postgres roles), managed cron/outbox worker execution (`/api/cron/subscription-sweep`), KMS secret injection, and automated TLS + custom-domain `origin-policy` wiring.
