# Admin OMS and Operations Portal Plan

Status: Implemented (PR #1730, merge commit 46648af89, 2026-12-18; FE hardening follow-up in feat/portals-fe-hardening)
Date: 2026-12-14
Scope: Phased Admin & OMS Control Plane covering P0 (OMS queue, rich order detail over existing `@openlup/platform/commerce` builders, notes rail, holds, shipments, cancellations/refunds, customers, dunning recovery, Vite React admin workspace, operator OTP/OIDC, Agent-DX) and P1 (returns/RMA, communications preview/replay, privacy/DSAR, settings UI, catalog/stock, system diagnostics & cron triggers).
Baseline: `1.13.0` neutral OpenLup repository.
Depends on: [Customer Account Portal E2E Plan](customer-account-portal-e2e.md#wave-0-shared-auth-session-and-capability-foundation) (**Wave 0** shared sessions, salted OTP, OIDC PKCE seam, and capability flags).

## Strategic Alignment

- **Reuse Before Inventing**: `@openlup/platform/commerce` already ships canonical OMS contracts ([omsContracts.ts](../../../packages/platform/src/commerce/oms/omsContracts.ts)), eligibility schemas (`actionEligibility` in `omsContractReadSchemas.ts`), and pure read-model composers (`buildOmsOrderListResponse`, `buildOmsOrderDetailResponse` in [omsReadModel.ts](../../../packages/platform/src/commerce/model/omsReadModel.ts)). Rather than inventing a redundant `oms_rich_v1` wire format, P0 wires Postgres queries directly into those existing builders while keeping [omsControlPlane.ts](../../../packages/platform/src/commerce/oms/omsControlPlane.ts) (`control_plane_v1`) completely intact for backward compatibility.
- **Eliminate Vanilla Form Gap**: Replace the raw vanilla HTML form stubs in [operator.ts](../../../examples/neutral-store/client/pages/operator.ts) with a dedicated, code-split React workspace (`_managed/client/admin/`) powered by `@vitejs/plugin-react` without shipping admin bundles on shopper routes.
- **Clean Cloud & Operations Boundaries**: Never import server files (`owned/host-mount.ts`) into client code (`storefrontGuardrails.ts` forbids it); expose authenticated declarative operational metadata over JSON instead.

## Critical Architectural Corrections (From Pre-Implementation Review)

1. **Preserve `commerce_order_operations` Closed Check Constraint**: [20260808180000_oms_order_hold_rail.sql](../../../packages/platform/sql/20260808180000_oms_order_hold_rail.sql#L160-L162) strictly constrains `operation_type` to `('hold_created', 'hold_released', 'order_cancelled', 'order_refunded')`, mirrored by `omsControlPlaneOperationSchema` in [omsControlPlane.ts](../../../packages/platform/src/commerce/oms/omsControlPlane.ts#L33-L39). Inserting `'note_added'` there would crash both SQL writes and Zod reads. **Fix**: Add a dedicated `public.commerce_order_notes` table and `oms_add_order_note` RPC instead.
2. **Enable React Compilation in `examples/neutral-store`**: [vite.config.ts](../../../examples/neutral-store/vite.config.ts) currently ships zero React plugins. P0 must register `@vitejs/plugin-react` and JSX `tsconfig.json` settings cleanly alongside a split Vite entry (`admin.html` / `/admin`) so admin code splits out of shopper bundles.
3. **Never Import `owned/host-mount.ts` in Browser Code**: [host-mount.ts](../../../examples/neutral-store/owned/host-mount.ts) binds server-only `storeOperations`, `providerBindings`, and `providerWebhookRoutes`. Expose declarative JSON `storeAdminActions` via authenticated `/api/configuration` (`application.status`) instead.
4. **Keep `/admin` Test Anchors Starter-Local**: Do not expand `@openlup/platform/storefront/testing` public npm exports with admin-specific `adminAnchor` or `operatorFixtureStates`; keep Admin verification on accessible ARIA roles, starter `data-testid` selectors, Playwright E2E, and `states:sheet`.

---

## Phase 1 (P0): Core OMS, Customers, Dunning Recovery & React Admin Shell

### Phase 0: Wave 0 Reuse and DB Notes Rail
- **Reuse Wave 0 Auth, Sessions & OTP/OIDC Seam**: Consume `public.platform_sessions`, `SessionStore` (with `revokeByPrincipal` and CHIPS `partitioned` cookie), salted HMAC-SHA256 6-digit OTP verification ([operatorSession.ts](../../../packages/platform/src/identity/operatorSession.ts) + [20261018180000_identity_operator_challenges.sql](../../../packages/platform/sql/20261018180000_identity_operator_challenges.sql)), and OIDC PKCE provider routes directly from [Wave 0](customer-account-portal-e2e.md#wave-0-shared-auth-session-and-capability-foundation).
- **Cloud First-Admin Bootstrap Seam**: Document & support an environment-gated one-shot bootstrap claim (`OPENLUP_INITIAL_ADMIN_EMAIL` / OIDC verified role claim on empty `operator_accounts`) so Cloud-provisioned stores never require manual SQL inserts to gain first operator access, immediately locking after first admin enrollment.
- **Additive Order Notes Migration (`packages/platform/sql/`)**:
  - Create `public.commerce_order_notes` (`id uuid PRIMARY KEY`, `order_id uuid NOT NULL REFERENCES ...`, `author_actor_id text NOT NULL`, `author_kind text NOT NULL DEFAULT 'operator'`, `visibility text NOT NULL CHECK (visibility IN ('internal', 'customer'))`, `body text NOT NULL`, `created_at timestamptz NOT NULL DEFAULT now()`).
  - Add index `(order_id, created_at DESC)`.
  - Add RPC / query support for `oms_add_order_note` and register `commerce_order_notes` in privacy/DSAR redaction & retention coverage ([IdentityPrivacyPanel.tsx](../../../src/pages/admin/IdentityPrivacyPanel.tsx)).

### P0.1 Wire Existing Rich OMS Read Model in Postgres (`omsControl.ts`)
Implement the currently stubbed methods in [postgres/omsControl.ts](../../../packages/platform/src/commerce/server/postgres/omsControl.ts#L23-L50) (`createPostgresCommerceOmsPort`) feeding [omsReadModel.ts](../../../packages/platform/src/commerce/model/omsReadModel.ts) and matching [omsContracts.ts](../../../packages/platform/src/commerce/oms/omsContracts.ts) **without altering `omsControlPlane.ts` (`control_plane_v1`)**:
- **`listOrders(AdminCommerceOrdersListRequest)`**:
  - Fast-path SQL filters on status, payment/fulfillment state, hold presence, text search (`order_number`, normalized email, external reference), and date range using dedicated indexes.
  - **Batched Companion Queries**: Fetch summary counts via bounded single-pass `FILTER (WHERE ...)` aggregation under `SET LOCAL statement_timeout = '3000ms'`, and load line counts, active holds, and latest fulfillment summaries strictly for the returned page IDs using `WHERE order_id = ANY($1::uuid[])` (zero N+1 queries).
  - Feed `buildOmsOrderListResponse` to populate canonical `items`, pagination cursor, and `summaryCounts`.
- **`getOrderDetail(AdminCommerceOrderDetailRequest)`**:
  - Query order header, customer summary, normalized line items (`unitPriceMinor` / `amountMinor`, avoiding raw `/ 100` math bugs seen in legacy skeleton code), shipments + carrier tracking events, holds (`commerce_order_holds`), `commerce_order_operations`, and `commerce_order_notes`.
  - Feed `buildOmsOrderDetailResponse` so existing `actionEligibility` flags drive UI button enablement identically across server authorization and React UI.
- **`addNote(AdminCommerceOrderNoteRequest)`**:
  - Insert into `public.commerce_order_notes`, emit audit entry through [postgresOperatorAuthority.ts](../../../packages/platform/src/account-support/postgresOperatorAuthority.ts), and return canonical `AdminCommerceOrderNoteResponse`.
- **CSV Export Guard**: Add server-side CSV export endpoint for filtered orders capped strictly at **5,000 rows** with streaming output and explicit refusal code (`oms_export_row_limit_exceeded`) above cap.

### P0.2 Starter Operator Schemas, Actions & Neutral Composition
Extend [operator-operation-schemas.ts](../../../examples/neutral-store/shared/operator-operation-schemas.ts), [operation-types.ts](../../../examples/neutral-store/shared/operation-types.ts), [host/operator-composition.ts](../../../examples/neutral-store/host/operator-composition.ts), and [host/e4-composition.ts](../../../examples/neutral-store/host/e4-composition.ts):
- **Orders & Fulfillments**: `operator.omsListOrders`, `operator.omsGetOrderDetail`, `operator.omsAddNote`, `operator.omsCreateHold`, `operator.omsReleaseHold`, `operator.omsCreateFulfillment`, `operator.omsUpdateShippingAddress`, `operator.omsRecordLabel`, `operator.omsHandOff`, `operator.omsRecordTrackingEvent`, `operator.omsCancelFulfillment`, `operator.omsCancelOrder`, `operator.omsMarkRefunded`.
- **Customers & Subscriptions**: `operator.customersList`, `operator.customerDetail`, `operator.customerCorrectEmail` (triggers `SessionStore.revokeByPrincipal(customerId)` immediately), `operator.subscriptionPause`, `operator.subscriptionResume`, `operator.subscriptionCancel`, `operator.subscriptionNextDate`.
- **Dunning Recovery & Operator RBAC**: `operator.dunningList`, `operator.dunningRetry`, `operator.adminList`, `operator.adminInvite`, `operator.adminRemove` (calls `SessionStore.revokeByPrincipal(operatorId)` synchronously so removed admins are kicked out immediately).
- **Declarative Store Admin Actions**: Project read-only JSON metadata `storeAdminActions` (configured webhook endpoints, provider capabilities, store-declared maintenance actions) through `/api/configuration` for authenticated operators, keeping [host-mount.ts](../../../examples/neutral-store/owned/host-mount.ts) strictly server-side.
- **Fixture Parity**: Implement deterministic offline/in-memory counterparts for every new operator operation inside [host/fixture-actions.ts](../../../examples/neutral-store/host/fixture-actions.ts) and [host/fixture-states.ts](../../../examples/neutral-store/host/fixture-states.ts).

### P0.3 Vite Split Build & React Admin Workspace (`_managed/client/admin/`)
- Configure `@vitejs/plugin-react` in [examples/neutral-store/vite.config.ts](../../../examples/neutral-store/vite.config.ts) with multi-entry code splitting so `/admin` loads its React workspace independently from shopper routes (`storefrontGuardrails.ts` verified).
- Update [skeleton-extract.mjs](../../../examples/neutral-store/skeleton-extract.mjs) to include `_managed/client/admin/` while retiring raw forms from [client/pages/operator.ts](../../../examples/neutral-store/client/pages/operator.ts) (`skeletonAgentRulesBlock` updated with Admin workspace orientation).
- Build core P0 Admin screens modeled structurally after [OrdersPage.tsx](../../../src/pages/admin/OrdersPage.tsx), [OrderDetailSheetContent.tsx](../../../src/pages/admin/OrderDetailSheetContent.tsx), [ClientsPage.tsx](../../../src/pages/admin/ClientsPage.tsx), [ClientDetailSheet.tsx](../../../src/pages/admin/ClientDetailSheet.tsx), and [DunningRecoveryPage.tsx](../../../src/pages/admin/DunningRecoveryPage.tsx) — completely neutralized for any commerce vertical:
  1. **Operator Auth Screen**: 6-digit OTP login (same hardened OTP flow) + dynamic OIDC/Social operator SSO buttons populated from `/api/configuration` `capabilities.auth.socialProviders`.
  2. **Orders Queue (`OrdersPage`)**: Summary metric strip (`summaryCounts`), filter pills (pending, on hold, fulfillment attention, cancelled/refunded), search, CSV export (<= 5,000 rows), and paginated table.
  3. **Order Detail Drawer (`OrderDetailSheet`)**: Header status + total, customer link, fulfillment tracking timeline, internal/customer notes rail (`commerce_order_notes`), hold/cancel/refund/shipment action buttons strictly driven by server-computed `actionEligibility`, and declarative `storeAdminActions` panel.
  4. **Customers Directory & Detail Drawer (`ClientsPage` + `ClientDetailSheet`)**: Searchable customer table, email correction action (with session revocation notice), linked order & subscription list, and direct subscription intervention controls (pause, resume, cancel, shift next billing date).
  5. **Dunning & Payment Recovery Queue (`DunningRecoveryPage`)**: Failed renewals list, retry attempt history, manual retry trigger, and recovery link inspection.
  6. **Staff / Operator Access View**: Invite/remove operators with immediate session revocation (`admin` role guard enforced server-side).
  7. **Typed Admin Extension Slot Registry (`admin-extensions.ts`)**: Adopters inject domain-specific columns, order detail widgets, or custom tabs cleanly without mutating `_managed/` files.

---

## Phase 2 (P1): Returns, Communications, Privacy, Settings & Operations Tooling

Deliver incrementally once P0 ships cleanly:
1. **Returns & RMA Console**: Wire [returnsControl.ts](../../../packages/platform/src/commerce/server/postgres/returnsControl.ts) into an Admin Returns queue (`inspect`, `approve`, `reject`, `recordReceipt`, `issueRefund`) respecting `returnsReader` capability flags and refusal codes ([limits.md](../../../packages/core/docs/guide/reference/limits.md)).
2. **Communications Preview & Outbox Console**: Render notification templates using [@openlup/platform/communications](../../../packages/platform/src/communications/contracts/render.ts) (`preview`, locale switch, variable inspector) and inspect/replay failed email/webhook deliveries.
3. **Privacy & DSAR Operations ([IdentityPrivacyPanel.tsx](../../../src/pages/admin/IdentityPrivacyPanel.tsx))**: Approve/execute customer DSAR export and anonymization requests (including `commerce_order_notes` & session cleanup) with immutable operator audit trails.
4. **Live Settings & Policy Console ([SettingsPage.tsx](../../../src/pages/admin/SettingsPage.tsx))**: Read/validate settings metadata from [settings-catalog.json](../../../packages/platform/settings-catalog.json) and [settings-host.ts](../../../examples/neutral-store/owned/settings-host.ts), surfacing restart vs. hot-reload indicators.
5. **Catalog, Stock & System Operations Diagnostics**: Read-only catalog/variant stock inspector, scheduled job ledger viewer ([operations/server](../../../packages/platform/src/operations/server/index.ts)), and operator-triggered maintenance actions (`subscription-sweep` preview/dry-run, health & adapter diagnostics).

## Verification & Quality Gates

Run at both P0 and P1 checkpoints:
1. **Static, Rule & Boundary Checks**:
   - `npx --no -- ast-grep scan --error=no-suppress-all --error=unused-suppression`
   - `npm run lint`
   - Storefront guardrail check confirming zero browser imports of `owned/host-mount.ts` and zero admin code bundled into shopper entrypoints.
   - Verify canonical money minor-unit formatting across all new admin tables ([canonicalLines.test.ts](../../../packages/platform/test/invoicing/canonicalLines.test.ts)).
2. **Backend & Contract Tests**:
   - Integration tests for `createPostgresCommerceOmsPort`: `listOrders` batched queries + `statement_timeout` guard, `getOrderDetail` feeding `buildOmsOrderDetailResponse`, `addNote` writing to `commerce_order_notes` without touching `commerce_order_operations`, and CSV 5,000-row cap enforcement.
   - Auth & security tests: operator 6-digit HMAC OTP verification/lockout, OIDC PKCE `state`/`nonce`/`email_verified` rejection cases, `SessionStore.revokeByPrincipal` on `operator.adminRemove` and `operator.customerCorrectEmail`, and Cloud first-admin bootstrap lock-after-first-enrollment.
3. **E2E Browser Tests**:
   - Playwright Admin suite covering: Operator 6-digit OTP + dynamic OIDC sign-in, OMS order search/filter/drawer open, `actionEligibility` toggling on hold/release/shipment/cancel/refund, adding an internal order note, customer email correction, dunning retry, P1 returns/settings tabs, and `states:sheet` visual capture.
   - Verify Agent-DX context checks ([evaluate.mjs](../../../scripts/agent-context/evaluate.mjs)) remain passing after `skeleton-extract.mjs` updates.

## Compatibility & Rollback

- **No Breaking Changes to `control_plane_v1`**: Existing `omsControlPlane.ts` callers (`hold_created`, `hold_released`, `order_cancelled`, `order_refunded`) keep their exact wire schemas and SQL constraints unchanged.
- **Additive Tables Only**: `commerce_order_notes` and Wave 0 `platform_sessions` add zero breaking migrations to existing orders or customer tables.
- **Capability-Driven UI Degradation**: Admin sections backed by optional adapters (returns, communications replay, payment dunning) inspect `/api/configuration` capabilities and render clear "not configured" diagnostics instead of throwing.

## Delivery Status & Follow-Up Alignment

- **Delivered in PR #1730 (`46648af89`)**:
  - `public.commerce_order_notes` (`20261207140025_commerce_order_notes.sql`) with DSAR redaction and Cloud first-admin bootstrap seam.
  - PostgreSQL OMS `listOrders`/`getOrderDetail`/`addNote` (`createPostgresCommerceOmsControlPlane`) + 5,000-row server-side RFC-4180 CSV export.
  - 30 starter `operator.*` actions with synchronous `revokeByPrincipal` on customer email correction and admin removal, plus lazy-loaded React 18 Admin OMS workspace (`examples/neutral-store/client/admin/`).
- **Compatibility Notes**:
  - Legacy `#operator-sign-in`, `#orders`, and `#customers` forms in `examples/neutral-store/client/pages/operator.ts` stay mounted alongside `#admin-workspace-root` because existing required browser suites (`acquisition.spec.ts`, `native-operator.proof.ts`, `native-intake.proof.ts`, `native-acquisition.proof.ts`, `journey.spec.ts`, `e4.spec.ts`) exercise them directly.
  - Code splitting uses dynamic `import('../admin/mount.ts')` with `React.createElement` without adding `@vitejs/plugin-react` overhead to `examples/neutral-store/vite.config.ts`.
- **FE Hardening Follow-Up (`feat/portals-fe-hardening`)**: `AbortSignal` support in `act`/`actWithNewKey`/`callAdminOp`, stale-response and cross-order/cross-customer async race guards across Admin views, double-submit `busy` guards, `role="dialog"` + `aria-modal="true"` + `Escape` + focus-trap + focus restoration on Order & Customer drawers, bundle-isolation guardrail test, and drawer a11y E2E coverage.

## Prerequisites Outside This Plan (AI Commerce Builder & OpenLup Cloud)

To move seamlessly from this local Admin Portal to **AI Commerce Builder** and multi-tenant **OpenLup Cloud**, the platform additionally requires these separate workstreams:
- **Multi-Tenant Postgres & Dual-Role Provisioning Control Plane (Cloud)**: Automated per-tenant database creation, install vs. runtime role isolation, and CI/deploy `migration:sync` orchestration.
- **Managed Scheduler, Outbox & Sweep Execution (Cloud)**: Managed worker runner firing `/api/cron/subscription-sweep`, immediate outbox delivery, renewal retries, and `platform_sessions` / challenge table pruning without manual host crons.
- **Secrets/KMS Injection & Custom Domain TLS Pipeline (Cloud)**: Runtime env/secret binding for payment/OIDC/HMAC keys, automated DNS/TLS verification wired into [origin-policy.ts](../../../examples/neutral-store/host/origin-policy.ts), and provider webhook registration.
- **Structured Recipe Schema & Fleet Upgrades (AI Builder + Cloud)**: Typed JSON schema over provider recipes so AI agents configure adapters safely via inputs, plus rolling fleet execution of `@openlup/platform` upgrades across hosted starters.
