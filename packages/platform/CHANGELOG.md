# Changelog

Notable changes to this public-source workspace package are recorded here.
“Unreleased” means no npm version carries the change yet; immutable OpenLup
source previews may already ship some changes, and their release notes say
which. Stable APIs follow SemVer from 1.0.0; experimental symbols and test-support
subpaths retain their declared limits. This file keeps the current release and the two previous ones;
earlier releases are recorded verbatim in `packages/platform/CHANGELOG-HISTORY.md`
in the source repository.

## [Unreleased]

- Add `readStarterRenewalEstimate` to `@openlup/platform/subscriptions`.
  The account and upcoming reminder can show the next charge and the regular
  estimate for the third cycle using retained starter terms.

Migration: Pass the verified principal, client, subscription and scheduled
instant to the new read. Keep frozen payments authoritative. Existing
templates may ignore the optional `upcomingCharge.regularAmountMinor` field.

- Add `recheckDeliverySelection` to `@openlup/platform/shipping` for stores
  that verify a quoted service and pickup point before acceptance. Existing
  checkout bindings are unchanged.

Migration: Keep existing imports and stored destinations. To opt in, pass
the server-held quote and current selection port before accepting a new
order. Ask the buyer to reconfirm a changed service or pickup point.
Recover an accepted order from its receipt on replay. No schema change
is required.

- With `reconcileChanges`, opt into `reconcileDeliverySchedule` on
  `createPostgresLifecycleMessages` to report the current later cycle after
  parcel arrival. The existing reschedule template receives
  `payload.afterDelivery`. The first run includes eligible future dates from
  existing aligned cases. Omitting the flag preserves the previous scan.

Migration: The starter care worker opts in when upgraded. Review existing
aligned cases with a future renewal and the reschedule notice controls
before running it. Other hosts can omit the option to preserve their scan.

## [1.16.0]

- Publishable on the npm `latest` dist-tag as `1.16.0`, from tag
  `openlup-platform-v1.16.0`.

Add persistent platform sessions, salted HMAC-SHA256 6-digit OTP and OIDC PKCE helpers, customer order history/detail ports (`encodeCustomerOrderCursor`, `decodeCustomerOrderCursor`, `readCustomerOrderSummariesPage`), `commerce_order_notes` with DSAR redaction, and PostgreSQL OMS read/notes/CSV export support (`formatOmsOrdersCsv`, 5,000-row cap) for the Customer Account and Admin OMS portals, alongside subscription package edit review (`createSubscriptionEditSession`, `createCareWriteTracker`), deliberate admin order decisions, derived renewal states, physical return receipts (`commerce_return_receipts`), original order refund balance reads (`payment_order_refund_balance`), and guarded test-mail reconciliation.

Migration: Apply native migrations `20261207140023_catalog_price_setup_v1_target_readiness.sql`, `20261207140024_platform_sessions_and_otp.sql`, `20261207140025_commerce_order_notes.sql`, `20261219231500_commerce_return_receipts.sql`, and `20261219231800_order_refund_balance.sql` in chronological order before deploying matching catalogue readiness, portal, return-receipt, or refund-balance handlers. Existing unpaginated customer order readers keep their defaults.

`20261207140023_catalog_price_setup_v1_target_readiness.sql` refuses a v1
base-price write through `catalog_price_setup_apply` with
`catalog_price_setup_readiness_would_fail` (detail
`["catalog_1490_legacy_1340_invalid"]`) when the write would leave a
previously ready SKU unready. 1.15.0 committed such a write when the
catalogue already reported that reason for another SKU. Keep the SKU's gross
one-time and subscription prices valid, or use the v2 price setup.

`20261219231500_commerce_return_receipts.sql` adds a trigger on
`commerce_return_lines`. It refuses to insert, change or delete a line of a
return request whose status is no longer `requested`
(`commerce_return_lines_decided`) and to move a line to another request
(`commerce_return_lines_request_changed`). In 1.15.0 a role with direct write
rights on the table, such as `service_role`, could change the lines of a
decided request. Create a new request instead of editing a decided one.

`20261207140024_platform_sessions_and_otp.sql` grants `service_role`
`EXECUTE` on `subscription_delivery_alignment_confirm_replacement`, which no
1.15.0 native migration granted. That function records that a replacement
parcel was delivered and moves the next cycle later. Call it only after the
replacement reached the customer, and revoke the grant if no service-role
code needs it.

The managed admin invite and client auth-link gateways in `./identity` look
up an auth user by e-mail with `identity_find_auth_user_by_email`, and page
through the user list as before when that function is missing.

`createAdminBffPreflight` again exempts direct (`node-postgres`)
operator-token writes from the machine-write fence, as in 1.15.0.

Native and managed installations now use one canonical customer e-mail for
promotion limits. Both rails add `public.commerce_canonical_customer_email`
in 1.16.0; 1.15.0 SQL on either rail counted per-customer use by client row
only. Besides trimming, lowercasing and removing a `+tag`, the function
removes dots from the local part of `gmail.com` and `googlemail.com`
addresses, folds `googlemail.com` into `gmail.com`, and returns NULL for
blank input. The counts that use it are described under "Promotion limits by
customer e-mail" in Security hardening below.
`createPostgresQuoteCustomerEligibility` now asks the database for that key,
so its `plus_normalized` match kind also covers Gmail dot folding; the wire
value is unchanged. Its exact match now ignores case and surrounding spaces
in the stored e-mail, so such a client reports `matchKind: "exact"` instead
of `plus_normalized`.

Migration: Native installations apply
`20261219090001_security_v5_native_remediation.sql` and
`20261219231805_canonical_customer_email_parity.sql`; neither needs a
backfill.

Version 2 checkout goals accept a box, renewal groups and an optional
expected purchase total. Check for a bundle before reading a line SKU.
Inspect the verification findings for missing component, promotion and
group evidence. A valid selection alone cannot establish readiness.

Migration: When inspecting a v2 line, replace unconditional reads of
`line.sku` with `line.bundle ? line.bundle.code : line.sku` for display.
Keep the full bundle choices when reporting a validated selection. Older
SKU-only goals and observations require no changes.

The US test-card checkout can sell subscriptions on separate schedules
in one order. The first delivery is shared. Each subscription then renews
on its own with the original card, its own address and tax calculation.

Migration: Apply `20261207140029_checkout_group_obligations.sql` before
updating the starter and renewal worker. Follow “Separate renewal intervals”
in the checkout guide. Existing single schedules keep their current method.
Set `offer.independentRenewals` to `false` to stop new grouped purchases.
Keep the migration and original account for servicing existing payments.
Revoking a shared card stops charges on every linked subscription.
`subscription_method_health_read` adds `groupMethod: true` when the method
is the card linked to a purchase group; allow the field in strict parsers.

The US test-card checkout can combine a virtual subscription box and a
one-time extra on one schedule. The catalogue accepts explicit net targets.
Existing callers keep gross pricing. One optional automatic fixed discount
can apply to a single loose unit with the configured SKU.

Migration: Apply `20261207140028_checkout_net_box.sql` and update the
starter host and renewal worker together. Follow the net pricing instructions
in the reader guide under “Sell a virtual bundle”.
Use the same account and tax configuration for existing subscriptions.
Disable new box sales with `offer.bundleSales: false`. Keep the migration,
receipts and catalogue available for servicing. Live sales, coupon entry and
merchant-initiated refunds stay outside this test profile.

The native starter can exercise a mixed USD net-price checkout with one
renewal interval on its offline card fixture. Account order details now
add destination tax to the agreed net amounts once. The existing account
reader signature and response shape are unchanged.

Migration: Apply `20261207140026_checkout_us_mixed.sql` before updating the
native checkout host. Previously a tax-exclusive cart used one mode per
order. Keep those carts unchanged. For the controlled mixed exercise, pass
`lineKey` and `mode` together on each invocation line and keep their order
through tax calculation. Update the worker and host together before accepting
the first mixed order. Keep the original offline adapter, tax bridge and
receipts available for renewal and repair even after disabling new sales.
For mixed US orders using `@openlup/platform/payments/stripe` in test mode,
also apply
`20261207140027_checkout_payment_scope.sql`. Update the host and renewal
worker together. Set the adapter's own account reference to the test account
in the store's USD payment limits. Keep that account available for recovery.
The operator can reconcile signed initial-order refunds against paid positions
with a tax adapter that supports line reversals and recovery. Live sales and
store-initiated provider refunds remain outside this flow.

`public.payment_order_refund_review_orders()` returns the `order_id` of each
order whose `payment_order_refund_balance` status is `payment_review`. It
computes the balance only for orders with a refund, dispute or held-group
fact, instead of for every order. Like the balance read, it runs as a
security-definer function and only `service_role` may execute it. The
starter's support exception queue now reads refund review through it, with
the same rows and order.

Migration: Native installations apply
`20261219231807_order_refund_review_orders.sql`. It only adds the function.

`public.customer_support_receipts()` lists customer support requests,
invoice correction requests and operator reviews from
`customer_account_events` with digests of their keys and details instead of
the payload. Only `service_role` may execute it. The starter reads support
request receipts through it.

Migration: Native installations apply
`20261219231803_customer_support_receipts.sql`. It only adds the function.

When PostgreSQL skips a locked or superseded prepared retry, the native retry
driver keeps the original diagnostic and withholds the escalation callback.
A still-prepared attempt remains eligible for readback after its lease expires.
This change does not authorize another payment attempt.

Set `reconcileChanges: true` on `createPostgresLifecycleMessages` to include
reactivations, checkout bundle edits and stock waits. The worker rechecks
current facts, recipients and applicable delivery controls after binding.
Stage notices marked `reconciled` until send. Use `discardBinding` to clear
temporary renderings after dispatch. Return true from `isObsoleteCapture`
only for a proven stale capture before transport or a changed frozen
recipient after a recorded attempt. The worker suppresses future dispatch
and reports a failure for reconciliation even if the native receipt is
missing. Preserve the capture and transport receipt. An unavailable receipt
read is transient. A still-eligible change with updated facts during
rendering is deferred under its original key.

If a transport keeps separate durable evidence, implement
`hasPriorAttempt(messageKey)` to report a recorded attempt when the native
receipt is missing. Return false for a deferred or unattempted notice.
Throw if evidence is unavailable so the worker can retry before recording
a suppression or policy refusal. A stop after an attempt counts as a
failure for reconciliation, including a recipient change detected after
binding an upcoming reminder. This check leaves native receipts unchanged.

Implement `reconcileAtRiskReceipt` to restore accepted warning receipts without
sending. The worker checks up to 100 unresolved keys per subscription and
cause under lock before applying the day cap. It fails that warning if
the callback throws or the backlog exceeds this bound.

Migration: Existing callers can leave this option unset. Before opting in,
bind these notice kinds and stop any other consumer of stock-wait notices.

When the previous payment attempt needs reconciliation, a replacement
payment method can no longer trigger a new recovery schedule. Both token
redemption and a method webhook return `scheduled=false` with
`recovery_reconciliation_required` from the recorded-method scheduler. Check
the original attempt with the provider before retrying. A saved method alone
does not confirm the payment outcome. A net-priced renewal returns
`scheduled=false` with `recovery_manual_review` and records no retry schedule,
because its retry is always manual.

Every `reconcile` result of `subscription_retry_decision` now carries a
`reconcileReason`: `prepared`, `payment_outcome_unconfirmed`,
`failure_evidence_inconsistent`, `attempt_history_gap`, `legacy_carrier` or
`refused_method_unknown`. Routing is unchanged. The operator payment-failed
notice is sent for `attempt_history_gap`, `legacy_carrier` and
`refused_method_unknown` when no success evidence exists. No customer
payment-failed notice is sent for any reconcile cause.

Apply `20261219231802_recovery_reconciliation_guard.sql` and
`20261219231804_retry_reconcile_reason.sql` before relying on these refusals.
The migrations preserve existing schedules and method bindings. Continue
reconciling attempts already in flight.

`subscription_retry_decision` now returns `reconcileReason`
`payment_outcome_unconfirmed` instead of `attempt_history_gap` or
`legacy_carrier` when the settlement intent has verified `payment.succeeded`
evidence or a capture awaiting review. Routing is unchanged. The operator
payment-failed notice is therefore no longer sent while a successful payment
may exist. Reconcile that payment with the provider before any retry.

The starter's `recoverSubscriptionPayment` now requests recovery details and
returns `support` for a `review_required` phase, so a reconcile obligation
never shows the authorized-retry text.

Apply `20261219231806_retry_reason_success_first.sql` before relying on the
changed reason.

A sandbox retry can now bind a method to its current evidence. Return
`methodEvidenceRef` from `readFrozenMandate` or include it in a direct
`NativeRetryRequest`. The neutral starter supplies it for scheduled and
operator retries. A change to that evidence before preparation prevents
dispatch, even when the method reference stays the same.

Apply `20261219231801_subscription_retry_decision.sql` before enabling
this check. Existing integrations that omit the optional field retain
their request shape. Reconcile previously prepared attempts as usual.

Set `freshOperationIds` on the driver or the binding's `retry` options
to restrict new attempts by canonical renewal operation UUID on each run.
An empty set still permits failure propagation and prepared readback.
Omitting it keeps the existing selection.

Recipe `server/` code may import only `node:crypto`, `node:buffer`,
`node:url` and `node:util`; move any other Node built-in behind a port the
application supplies, because the recipe isolation check now refuses it.

`createHardenedFetch` refuses `localhost`, private, loopback and link-local
addresses as allowed origins and request targets. When `fetchImpl` is the
global `fetch`, it also refuses hostnames that resolve to them. Use it only for
public HTTPS origins and reach internal services through another client.

Portable search and Customer 360 lookup, search and snapshot now have stable
schemas, types and version constants on `./account-support/read-contracts`.
Portable summary, detail and the combined read port remain experimental.
`stockWaitHealth` and its projection, state and notice types are stable.
The database reader, admin page, operator summary and timeline remain experimental.

Migration: Keep existing imports and v2 payloads. The PostgreSQL report now
refers to the shared read declarations in the read-contracts report. Compare
stock wait evidence at the same observation time without changing alert rules.
Use `./communications` for the stable `runCommunicationsAdapterConformance`
export. Its `./communications/testing` alias remains test support only.

Identity erasure through `createPostgresPrivacyUnitOfWork` in `./identity`
now also revokes the subject's platform sessions, redacts their order notes
and clears the contact's external reference and metadata. It calls
functions from `20261207140024_platform_sessions_and_otp.sql`,
`20261207140025_commerce_order_notes.sql` and
`20261219090001_security_v5_native_remediation.sql`, so erasure fails until
they are applied.

`createCustomerPreferencePrivacyContributor` also covers
`customer.communication_preferences`. Its export adds a `communication`
object and returns `{ payment: [], delivery: [] }` instead of `[]` for a
subject without a contact. Without the communication-preference functions
from `20261219090001_security_v5_native_remediation.sql`, the export reports
incomplete coverage with an `unresolved` obligation, and erasure refuses
with `PRIVACY_OWNERSHIP_UNDECLARED`.
Once an erasure prepares, writes to the communication preference tables
wait until its transaction ends.
`createIdentityPersonalDataContributor` now treats `external_ref`, and a
`metadata` object that holds only `checkout`, as owned contact fields. It
exports them and no longer reports them as unresolved, so an erasure that
1.15.0 refused for these fields can proceed.

Migration: Apply the three migrations before deploying a server that runs
privacy export or erasure. Update consumers that compare export payloads.

`createPostgresPackageEditor` and `createPostgresSizedEditor` in
`./subscriptions` now bind the preview `quoteHash` to the next cycle date.
A preview taken before the upgrade or before a reschedule fails apply with
`subscription_reprice_quote_not_accepted`. Previews of purchase-group
subscriptions also carry `packageEdit.shipping`.

Migration: Preview again after deploying, and do not keep quote hashes
across the upgrade. Allow the optional `shipping` field in strict parsers.

`createPostgresLifecycleMessages` rechecks every dunning notice before and
after `bind`. A customer notice is skipped with `notice_payment_ineligible`
when the subscription is no longer active, or the case, cycle, retry rung
or retry date has moved on. An operator notice that fails the first check
is skipped with `notice_policy_refused`. `payload.nextRetryAt` is removed
unless `subscription_retry_decision` routes the attempt to `retry`; before
`20261219231801_subscription_retry_decision.sql` it is always removed for
native retry obligations.

Migration: Make dunning templates work without `nextRetryAt`, and expect
fewer sends and the new skip reasons in monitoring.

`createNativeRetryDriver` dispatches a fresh retry only when
`subscription_retry_decision` routes it to `retry` or `authorized`, also
for rows selected for failure propagation. Without
`20261219231801_subscription_retry_decision.sql` it uses a conservative
filter: fewer than four attempts, no customer-action, hard-decline,
mandate-dead or webhook failure, and a recorded method that can be charged
unattended and was not already used for this attempt. A skipped row adds no
result entry.

Migration: Apply the migration before upgrading workers, and expect fewer
automatic retries.

`createPostgresRetryStore` in `./subscriptions` applies the same decision
once `20261219231801_subscription_retry_decision.sql` is applied.
`candidates` returns only obligations that `subscription_retry_decision`
routes to `retry` or `authorized`, so obligations that need customer action,
reconciliation or operator review, including net-priced renewals, are no
longer listed. `prepare` refuses every other route with
`subscription_retry_recovery_not_authorized`; 1.15.0 refused only from the
fourth attempt, or after a hard decline, without a recovery authorization.
For a subscription without recorded payment method references, `prepare`
can also fail with PostgreSQL `lock_not_available` while another transaction
updates the subscription's method state.

Migration: Send obligations that the store no longer lists, or that
`prepare` refuses, to customer recovery, reconciliation or operator review
instead of charging them. Retry after `lock_not_available`.

`createPostgresPaymentMethodStore().schedule` in `./payments`, with its
default `method_ref_webhook` entry, starts a recovery retry without a
redeemed recovery link only when `subscription_retry_decision` routes the
obligation to `retry`. After a customer-action, authentication or
dead-mandate failure, or with a method that was refused or cannot be charged
unattended, it now returns `scheduled=false` with `recovery_not_ready`.
1.15.0 refused this entry only without a pending retry date, from the fourth
attempt, after a `hard_do_not_retry` failure, or for a method updated before
the case opened. `schedulePostgresRetryOnDurableMethodUpdate` uses this
entry and then returns `not_scheduled` with the same reason, so
`consumePostgresPaymentMethodDelivery` schedules no retry either.
`createPostgresPaymentWebhookMethodRefPort` is unaffected by this change: it
schedules with the `recovery_redeem` entry, which already needed a redeemed
recovery link in 1.15.0, and returns only `replayed`. Redeeming the recovery
link can still schedule the retry after such a webhook.

Migration: Send the customer the recovery link after these failures instead
of relying on a saved method alone. Apply
`20261219231804_retry_reconcile_reason.sql`.

`createPostgresCommerceOmsPort` in `./commerce/server/postgres` now answers
`listOrders`, `getOrderDetail` and `addNote` instead of throwing
`CommerceOmsPersistenceError`. Detail and notes need
`20261207140025_commerce_order_notes.sql`. `listOrders` accepts the page,
page size, search, status, mode, date range and withdrawn-order selectors
with the created or updated sort. It throws a validation error for the
`attention_priority_desc` sort and for the payment, fulfilment, inventory,
accounting, provider, attention and next-action filters. Remove any fallback
that relied on the error.

The native checkout and acquisition persistence in
`./commerce/server/native-checkout` refuse a new tax-exclusive order that
carries a purchase selection with `CommerceOrderDraftPersistenceError`
(`exclusive_purchase_selection_unavailable`) until
`20261207140026_checkout_us_mixed.sql` is applied.

`createDbBackedCommerceQuotePort` in `./pricing` throws `CommerceQuoteError`
`PRICING_INVARIANT_VIOLATION` with reason
`included_vat_quote_total_negative` instead of returning a negative net or
tax total. Its quotes also carry the `subscription_price_fallback`
component described for `@openlup/core`.

`editCutoff` in `./account-support` subtracts the edit window in absolute
hours, as PostgreSQL does. In a process outside UTC the result can move by
one hour across a daylight-saving change. Customer order detail from the
PostgreSQL store can include `paidActivationGaps`, and provider audit
payloads from `@openlup/platform/payments/stripe` add `cardOnly`, `providerChargeId`, `livemode` and
`providerAccountRef`. Allow these fields in strict parsers. OMS order money
derivation no longer logs mismatch diagnostics with `console.warn`.

Experimental subpaths and options also change:

- `./observability`: attribute keys containing `private_key`, `tax_id`,
  `pesel`, `magic_link` or `session_id` (with `_`, `-` or no separator) and
  keys with an `otp`, `pin` or `nip` segment, such as `user_pin` or
  `smsOtp`, are redacted. String values also redact URL passwords, JWTs and
  `sk_`, `rk_` and `whsec_` keys. Keys containing `ssn` or `cvv` stay
  redacted.
- `./recipe-guardrails`: recipe egress patterns and CSP directives refuse a
  wildcard over a public suffix, such as `*.vercel.app` or `*.co.uk`, and
  need at least two host labels. The ambient-fetch and environment-read
  rules also refuse bracket, aliased and destructured access and network or
  `process` module imports. Use explicit origins and ports.
- `./lifecycle`: `evaluateCheckoutGoal` reports `checkout_promotion_unproven`
  for a `mixed_extra` capability and new fix text for a refused v2
  selection. Invalid v2 goals give different validation paths. `openlup
  verify --app` adds `checkout.recheck` to JSON output and requirement and
  recheck lines to text output.
- `./adapter-kit`: `createHardenedFetch` also refuses `.localhost` names,
  reports `PRIVATE_IP_REJECTED` when a name resolves to a private address
  and `UPSTREAM_NETWORK_ERROR` when that lookup fails.
- The `expectedOneTimePromotion` option of
  `createPostgresAcquisitionCheckoutPersistence` also requires the
  promotion to be inside its validity window, otherwise
  `acquisition_terms_changed`.

`expandCheckoutBundles` and `resolveCheckoutBundles` remain experimental and
gain overloads with an optional `amountKind`. The API report lists the old
signatures as removed, but calls without `amountKind` compile unchanged and
return gross amounts.

`createPostgresLifecycleMessages` can include the next renewal's items,
cadence, shipping, discount, tax status and prior paid renewal in
`payload.upcomingCharge`. Obsolete or blocked reminders are suppressed.

Migration: Set `requireUpcomingCharge` to opt in. Existing hosts retain
their current payload by default. Hosts with immutable captures can supply
`isObsoleteCapture` to classify a proven pre-send mismatch during binding.
A proven mismatch permanently stops dispatch for that source. The worker
preserves any failed receipt and reports the need for reconciliation.

### Security hardening

1.16.0 is the first release that applies the
security-hardening exception of the stable compatibility policy
to the 1.x compatibility contract. Each change below narrows documented
behaviour of a stable subpath or of the shipped SQL to close a security
weakness. Each entry states what 1.15.0 did, what 1.16.0
does and the action your application takes, and names the setting that keeps
the earlier behaviour where one exists.

The hardening spans native SQL, managed SQL, authentication redirects, the data gateway, outbound egress and storage adapters:

- Native SQL (`20261219090001_security_v5_native_remediation.sql`): adds `commerce_canonical_customer_email`, advisory-locked promotion redemptions accounting for active reservations, privacy export/erasure coverage for `customer_communication_preferences*`, and SHA-256 `grant_digest` lookup on `subscriber_review_access_grants`.
- Managed SQL (`supabase/migrations/20261219090000_security_managed_closure_and_recovery.sql` and `supabase/migrations/20261219220000_revoke_default_browser_select.sql`): pins `pg_temp` in `SECURITY DEFINER` search paths, tightens role and function ACLs plus admin RLS policies, validates payment method chargeability on expired dunning recovery redeem, adds `identity_find_auth_user_by_email`, and revokes default `public` table `SELECT` grants from `anon` and `authenticated` for newly created tables.
- Runtime: checks auth e-mail redirect origins and paths, refuses filterless query-builder updates, pins data gateway claims to their lane, requires 256-bit customer session tokens, adds `createHardenedFetch` SSRF/DNS-rebinding protection, and validates blob list prefixes and content types. Workspace dev dependencies update `vite` to `8.1.7` and `minimatch` to `11.0.18`.

Migration: Apply `20261219090001_security_v5_native_remediation.sql` in chronological native order (and `supabase/migrations/20261219090000_security_managed_closure_and_recovery.sql` followed by `supabase/migrations/20261219220000_revoke_default_browser_select.sql` on managed PostgreSQL) before deploying the `1.16.0` server runtime.

#### Auth send-email hook redirect origin

In 1.15.0 the Auth send-email hook in `./communications` accepted a
`redirect_to` on another origin and did not check the path. It also set
permissive CORS headers on its JSON responses and on `OPTIONS`.

In 1.16.0 the hook checks `redirect_to` before it sends. Its configured
origin is the first that is set of `APP_BASE_URL`, the composition's
`legacyBaseUrl`, `CUSTOMER_AUTH_REDIRECT_ORIGIN` and `SITE_URL`, otherwise
the host's default origin. The hook answers 500 with `Email origin policy
failed: invalid_email_origin` and sends no mail when:

- `redirect_to` has a different origin or carries user credentials;
- the configured origin uses `http` on a host other than `localhost`,
  `127.0.0.1` or `[::1]`;
- the redirect path fails the magic-link return-path rules.

An empty `redirect_to`, when the request has no `site_url` and the
composition no `defaultRedirectTo`, falls back to the default origin
(`EMAIL_DEFAULT_ORIGIN` or the composition's `defaultOrigin`), and the hook
refuses it in the same way when that origin differs from its configured
origin.

A callback with one `returnTo` passes when the callback path and the decoded
`returnTo` value each pass those rules and the target has no `returnTo` of
its own. A hidden preview origin error still reports the origin resolver's
own code, as in 1.15.0. The hook no longer sets CORS headers, including on
`OPTIONS`. The auth service calls it server to server.

Migration: Before upgrading, set the configured origin to the `https`
origin of every `redirect_to` the application sends, including `www` and
apex variants and preview hosts, and make the auth provider's site URL use
the same origin. A deployment accepts one origin, so give each preview
deployment its own setting. Add your own CORS headers on the host route only
if a browser caller relied on them.

#### Webhook signature versions

In 1.15.0 `verifyStandardWebhookSignature` in `./communications` compared
the digest after any version prefix.

In 1.16.0 a signature matches only as `v1,<base64>` or as a legacy bare
digest. Any other version prefix, such as `v2,<base64>`, no longer matches,
and the Auth send-email hook answers 401 for it. Space-separated signatures
for key rotation remain supported.

Migration: Use `v1,<base64>` for HMAC-SHA256 signatures.

#### One-time code verification

In 1.15.0 `createCustomerVerifyOtpHandler` in `./identity` did not check the
`Content-Type` or `Origin`, did not limit attempts, and did not compare the
verified session e-mail with the request e-mail.

In 1.16.0 the handler allows 10 verification attempts per client address and
e-mail in a 15-minute window, then answers `RATE_LIMITED`. A successful
verification releases the budget. Each process keeps its own count, so every
instance of a multi-instance deployment allows its own 10 attempts. The count
is best effort: a process tracks at most 50,000 address and e-mail pairs and
drops the oldest when full. When `APP_BASE_URL`,
`CUSTOMER_AUTH_REDIRECT_ORIGIN` or `SITE_URL` is set, a request whose
`Origin` matches none of them gets `FORBIDDEN`. Without them the handler does
not check `Origin`. A `Content-Type` that is present and not JSON gets 400,
and the handler returns 401 when the verified session e-mail differs from the
request e-mail.

Migration: Behind a proxy or load balancer, pass `extractClientIp`, as for
the magic-link handler. Otherwise every request counts against the proxy
address, and one party's failed attempts can exhaust the budget for another
customer's e-mail. Send `application/json` and the e-mail the code was
issued for.

#### Customer session token length

In 1.15.0 a custom `generateToken` for `createPostgresCustomerSessionBinding`
or `resolveCustomerSessionBinding` in `./identity` could return a token of
any length.

In 1.16.0 it must return a base64url token of at least 43 characters
(32 bytes); a shorter token makes `requestChallenge` throw
`customer_challenge_token_entropy_insufficient`.

Migration: Lengthen short tokens in test fixtures and proofs that supply
their own `generateToken`.

#### Magic-link request checks

In 1.15.0 `createCustomerMagicLinkHandler` and `createAdminMagicLinkHandler`
in `./identity` checked neither the `Content-Type` nor the `Origin` of a
request.

In 1.16.0 both handlers answer `BAD_REQUEST` for a `Content-Type` that is
present and not JSON, and `FORBIDDEN` for an `Origin` other than the
resolved magic-link origin or one of `redirectOrigins`. Requests without
these headers pass as before.

Migration: Add every storefront origin that posts to a magic-link route to
`redirectOrigins`, and send `application/json`. Listing an origin in
`redirectOrigins` keeps accepting its requests.

#### Direct admin sign-in configuration

In 1.15.0, on `node-postgres`, `resolveAdminAuthBinding` in `./identity`
continued with operator identity sign-in alone, when that was configured,
if `PLATFORM_OPERATOR_TOKEN` or `PLATFORM_OPERATOR_ID` was set without a
valid operator configuration.

In 1.16.0 that combination resolves to `direct_admin_auth_config_invalid`.

Migration: Complete the operator token configuration, or unset both
variables to use operator identity sign-in alone.

#### Admin user handler error text

In 1.15.0 the admin user handlers in `./identity` returned internal error
text.

In 1.16.0 an invite that fails without a mapped code, or with
`IDENTITY_ACTION_FAILED`, answers `Admin user invite failed`. A removal that
fails without a mapped code, or with `UPSTREAM_UNAVAILABLE`, answers
`Admin user revoke failed`. Mapped refusals such as `SELF_REVOKE_FORBIDDEN`
keep their message.

Migration: Branch on the error code rather than the message text.

#### Request body parsing

In 1.15.0 `adaptRequest` in `./http` parsed any buffered body that started
with `{` or `[` as JSON, whatever its `Content-Type`.

In 1.16.0 it parses a buffered body as JSON only for `application/json`, an
`application/*+json` type or `application/csp-report`, or when the
`Content-Type` is absent or empty and the body starts with `{` or `[`. Any
other type leaves `req.body` as the trimmed text.

Migration: Send a JSON content type, or parse a string `req.body` in the
handler. For example, `navigator.sendBeacon` with a string body sends
`text/plain`.

#### BFF request URLs

In 1.15.0 `createBffDispatcher` in `./bff` routed a request URL that
contains a backslash or starts with `//` by its path and threw on malformed
percent-encoding in a route parameter. `rewriteBffRouterRequestUrl` accepted
those URL shapes. Both read the `Host` header.

In 1.16.0 the dispatcher answers 400 `BAD_REQUEST` with `Invalid request
URL` for these URLs and for malformed route-parameter encoding.
`rewriteBffRouterRequestUrl` throws `URIError` for the same URL shapes.
Neither reads the `Host` header any more.

Migration: Send normalised request paths. Handle the 400 answer where a
client built such URLs.

#### Data gateway queries and claims

In 1.15.0 `PgGatewayClient.rpc` in `./data` resolved a function name through
`search_path`, `PgQueryBuilder` compiled an update without a filter, and
`createPostgresDataGateway` passed a supplied `role` claim on the actor lane
and set no claims for anonymous or service work.

In 1.16.0 `PgGatewayClient.rpc` calls `public.<name>(...)`, so a function
outside `public` no longer resolves, and tests or proxies that match the SQL
text see the qualified name. `PgQueryBuilder` refuses an update without a
filter. `createPostgresDataGateway` clears `request.jwt.claims` for anonymous
work, sets the `service_role` claim on the service lane, and always sends
`role: "authenticated"` on the actor lane, ignoring a supplied `role` claim.

Migration: Call RPC functions in `public`, add a filter to every update, and
do not rely on a custom `role` claim on the actor lane. Update tests or
proxies that match the SQL text.

#### Blob prefixes and content types

In 1.15.0 the blob adapters in `./blob` did not check list prefixes or
upload content types.

In 1.16.0 `list` on `createSupabaseBlobStorage`, and `list` and
`listDetailed` on `createVercelBlobStorage`, refuse a prefix that fails the
key rules (`blob_prefix_invalid`); an empty prefix still lists everything.
`createS3BlobStorage` refuses an empty content type or one with control
characters on `upload` and signed uploads (`blob_content_type_invalid`).
Other adapters and methods are unchanged.

Migration: Pass list prefixes that follow the key rules, and set a
non-empty content type without control characters.

#### Literal bundle search

In 1.15.0 the bundle catalogue stores in `./catalog` treated `%`, `_` and
`\` in the `listBundles` `query` as wildcards.

In 1.16.0 they match these characters literally.

Migration: Do not rely on wildcards in a bundle search query.

#### One-time code after an e-mail change

In 1.15.0 `public.customer_identity_challenge_redeem` redeemed an unexpired
customer challenge without comparing it with the client's current e-mail.
A code issued before the customer's e-mail changed still signed in, and a
client without an e-mail made the store in `./identity` throw.

In 1.16.0, with `20261219090001_security_v5_native_remediation.sql`, the
function returns NULL and leaves the challenge unused when the client's
current e-mail is missing or no longer matches the e-mail the code was
issued for. `createPostgresCustomerChallengeStore` then returns `null`,
`verifyChallenge` returns `null`, and `createCustomerVerifyOtpHandler`
answers 401 `UNAUTHORIZED`.

Migration: Ask customers to request a new code after changing their e-mail
address. Treat a `null` result from `redeem` or `verifyChallenge` as an
invalid or expired code.

#### Promotion limits by customer e-mail

In 1.15.0 the promotion SQL counted per-customer redemptions and
reservations by client row only, on managed and native installations. On
native installations the paid-order counts behind first-order and
paid-history conditions also used that one client row, a quote's global
count included only redeemed claims, and an order draft counted expired
reservations that were not yet swept.

In 1.16.0 these counts span every client row whose
`commerce_canonical_customer_email` equals the customer's, so `+tag`
variants, dotted and undotted Gmail spellings and `googlemail.com` addresses
count as one customer. A client row without an e-mail still counts alone.

- Managed: `private.commerce_promotion_code_claim_checked`,
  `commerce_promotion_codes_quote_candidates` and
  `commerce_promotion_codes_quote_candidates_v2` count reserved and redeemed
  claims across those rows. A claim takes a lock per code and customer.
- Native: `commerce_promotion_paid_order_counts`, the per-customer count of
  `commerce_promotion_redemption_counts` and
  `commerce_create_promoted_order_draft_with_outbox` count across those rows,
  which reaches `./promotions` and `./commerce/server/native-checkout`. An
  order draft takes a lock per promotion and customer e-mail. A quote's
  global count also includes unexpired reservations, and a draft no longer
  counts expired reservations.

The refusal codes are unchanged.

Migration: Expect a customer with several client rows for one mailbox to
reach a per-customer limit, or to fail a first-order condition, sooner, and
expect a quote to report a global limit while reservations are held. No
setting restores counting by client row.

#### Managed payment recovery methods

In 1.15.0 `subscription_resume_after_expired_dunning` stored the supplied
payment method reference and kind, then checked only that the subscription
had some chargeable stored method.
`subscription_record_payment_recovery_before_expired_resume` stored the
supplied reference and kind without checking a stored method row.

In 1.16.0 `subscription_resume_after_expired_dunning` refuses with
`subscription_resume_after_expired_method_not_chargeable` unless the supplied
reference is an active stored method of that subscription and client that
permits unattended charges and has not expired. It stores the stored
method's kind and ignores the supplied kind.
`subscription_record_payment_recovery_before_expired_resume` refuses with
the same code when a stored method with that reference belongs to another
client or subscription, is inactive or expired, or does not permit
unattended charges. When a stored method exists, its kind replaces the
supplied kind in the subscription and in the recorded event. Without a
stored method row, it continues as before.

Migration: Record the replacement method before you resume an expired
subscription with it, and pass the provider reference of that method.

#### Managed feedback and signup-attempt functions

In 1.15.0 `submit_feedback_by_hash` updated a feedback row again after it was
submitted, stored `p_photo_urls` and stored `p_open_feedback` at any length.
An out-of-range rating failed on the table's check constraint.
`public_record_signup_attempt` counted both quotas before deciding and
returned the e-mail count on an IP refusal.

In 1.16.0 `submit_feedback_by_hash` refuses a second submission with
`feedback_already_submitted` and a rating outside 1 to 5 with
`feedback_invalid_rating` (SQLSTATE `22023`). It ignores `p_photo_urls`
and keeps the first 4,000 characters of `p_open_feedback`.
`public_record_signup_attempt` serializes attempts per endpoint and hashed
address and e-mail. On an IP quota it returns `ip_quota` with
`attempts_by_email` 0 and does not count e-mail attempts.

Migration: Submit feedback once, store photos through another path, and
limit free text to 4,000 characters. Do not read `attempts_by_email` after an
`ip_quota` refusal.

#### Managed definer search paths and account-event keys

In 1.15.0 the managed SQL left the `search_path` of each SECURITY DEFINER
routine as it was and accepted repeated account-event idempotency keys.
`20261219090000_security_managed_closure_and_recovery.sql` pins `pg_temp`
in those search paths and adds a unique idempotency index on account
events. It aborts for some routines, as listed below, and on duplicate keys.

Migration: Before a managed installation upgrades to this release, run this read-only
preflight as the migration role. It reports what
`20261219090000_security_managed_closure_and_recovery.sql` will refuse or
change. The first query lists SECURITY DEFINER routines in `public` and
`private` whose `search_path` does not end in `pg_temp`:

```sql
WITH definer AS (
  SELECT n.nspname AS schema_name, p.proname AS routine_name,
    pg_catalog.pg_get_function_identity_arguments(p.oid) AS identity_args,
    pg_catalog.pg_get_userbyid(p.proowner) AS owner_name,
    (SELECT pg_catalog.substr(cfg, 13) FROM pg_catalog.unnest(p.proconfig) AS cfg
      WHERE cfg LIKE 'search_path=%' LIMIT 1) AS search_path
  FROM pg_catalog.pg_proc p
  JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname IN ('public', 'private') AND p.prosecdef
    AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend dep
      WHERE dep.classid = 'pg_catalog.pg_proc'::regclass AND dep.objid = p.oid AND dep.deptype = 'e')
), parsed AS (
  SELECT definer.*, ARRAY(
    SELECT token.value
    FROM pg_catalog.unnest(pg_catalog.string_to_array(definer.search_path, ',')) WITH ORDINALITY AS raw(value, ordinal)
    CROSS JOIN LATERAL (SELECT pg_catalog.btrim(pg_catalog.btrim(raw.value), '''') AS value) AS token
    WHERE token.value <> '' ORDER BY raw.ordinal
  ) AS tokens
  FROM definer
)
SELECT schema_name, routine_name, identity_args, owner_name, search_path,
  pg_catalog.cardinality(tokens) = 0 AS no_search_path,
  '""' = ANY (tokens) AS empty_token,
  owner_name <> current_user
    AND NOT (SELECT rolsuper FROM pg_catalog.pg_roles WHERE rolname = current_user)
    AND NOT pg_catalog.pg_has_role(current_user, owner_name, 'MEMBER WITH ADMIN OPTION') AS owner_not_administered
FROM parsed
WHERE pg_catalog.cardinality(tokens) = 0
  OR pg_catalog.lower(tokens[pg_catalog.cardinality(tokens)]) <> 'pg_temp'
ORDER BY schema_name, routine_name, identity_args;
```

- `no_search_path`: the upgrade sets `pg_catalog, pg_temp`, which breaks
  unqualified references to `public`. Set an explicit `search_path` that
  ends in `pg_temp` first.
- `empty_token`: the upgrade aborts. Replace the empty `''` entry with an
  explicit `search_path` that ends in `pg_temp`.
- `owner_not_administered`: the upgrade aborts. Transfer the routine to the
  migration role, or grant that role ADMIN on the owner.

Rows without a flag are rewritten safely. The second query lists account
events that would abort the new idempotency index:

```sql
SELECT client_id, event_type, payload ->> 'idempotencyKey' AS idempotency_key, count(*) AS row_count
FROM public.customer_account_events
WHERE payload ->> 'idempotencyKey' IS NOT NULL
GROUP BY client_id, event_type, payload ->> 'idempotencyKey'
HAVING count(*) > 1
ORDER BY client_id, event_type, idempotency_key;
```

Keep one row for each listed key and remove the others before upgrading.

The migration sets `lock_timeout` to 2 seconds and aborts when it waits
longer for a lock; run it again when fewer sessions hold locks.

#### Managed browser access

In 1.15.0 the browser roles held the table grants listed below and could
execute `public_record_signup_attempt`, both `submit_package_ratings_by_hash`
overloads, `get_feedback_by_hash` and `catalog_publication_require_human_admin`.
Admin policies on legacy tables accepted any `admin_users` row.

In 1.16.0 `authenticated` loses `INSERT` and full `SELECT` on `public.customer_account_events`, and the customer insert policy is dropped; browser sessions keep `SELECT` on `id`, `client_id`, `event_type`, `entity_type`, `entity_id`, `occurred_at` and `created_at` only. `anon` loses `SELECT` and `INSERT` on `public.admin_users`. Admin policies on the legacy tester, waitlist, business inquiry and e-mail webhook attempt tables and one legacy event table now require `public.is_admin_user()`, an active membership with the `admin` role, so inactive and non-admin members lose browser access to them. Only `service_role` may execute those five functions, and only `service_role` may execute `commerce_canonical_customer_email` and `identity_find_auth_user_by_email`, which are new in 1.16.0. Where the `openlup_mcp_reader` role exists, it loses `EXECUTE` on these functions except `commerce_canonical_customer_email`, and on `submit_feedback_by_hash`. It also loses table-wide `SELECT` on `public.feedback` and `public.commerce_order_feedback` and keeps `SELECT` on named columns only: every `feedback` column except `hash`, and every `commerce_order_feedback` column except `token` and `effect_token`. Tables that `postgres` creates in `public` no longer grant `SELECT` to `anon` and `authenticated` by default; existing tables keep their grants.

Migration: Move any browser write or `payload` read of account events, and any browser call to the functions above, to a server path. A reader query on the two feedback tables must select named columns instead of `*`. Any newly added managed-rail table intended for direct browser reads must declare an explicit `GRANT SELECT` alongside RLS policies.

## [1.15.0]

- Publishable on the npm `latest` dist-tag as `1.15.0`, from tag
  `openlup-platform-v1.15.0`.

Customer account mutation schemas accept a ten-digit local phone number
when configured with calling code 1. Existing nine-digit policies are unchanged.

Migration: No database change is required. Select the new policy in the
account host when serving this numbering plan.

New subscription drafts using the acquisition adapter protect campaign
selection through commit, including an empty region. A concurrent definition
write can require a fresh quote even if it concerns another region. Saved
receipts retain their original terms.

Migration: Apply the native forward `20261207140022_promotion_scope_lock.sql`
before upgrading the checkout server. The runtime needs execute access to
`public.commerce_lock_promotion_scope()` through the service role. No direct
write grant is required.

- The scheduler HTTP entry refuses malformed bearer headers with 401 and treats blank or non-string cron configuration as missing (503). The shared comparison refuses empty credentials.

Migration: Set a nonblank string for `CRON_SECRET`. Whitespace-only configuration previously returned 401.

- Offer pricing excludes a product for missing prices only when no sibling quote fails for another reason.
- Classic package edits refuse a currency change between current and desired prices, including frozen comparisons.
- When a changed quote has no context, `mergeSubscriptionAgreedQuote` accepts an optional complete `fallbackContext` from the host. A live context wins as a whole. Without either, the default subscription context uses the requested cadence and an empty list of promo codes.

Migration: No action required. Supply only trusted subscription context when opting into the fallback.

An automatic renewal with a prepared payment attempt now returns
`awaiting_provider` when the original payment channel is unavailable.
Restore that channel to reconcile the original attempt on a later run.

Settlement reads now require an active activation record before counting a
subscription purchase. They reject malformed typed refund evidence and include
verified native sandbox renewals in test reports. Repeat affected reads to
refresh saved totals.

Migration: Grant the dedicated reporting role read access to
`subscription_renewal_outcomes` before updating the reader. No schema change
is required.

The PostgreSQL reconciliation reader can match cumulative and incremental
refunds against complete statements, distinguish confirmed zero from missing
coverage, and report disputes and refund allocations separately.
The card adapter now retains signed mode and account scope for new disputes.
Existing events without scope are not backfilled.

Migration: Existing settlement reads are unchanged. To opt in, grant the
dedicated reporting role read access to payment provider transitions and
order refund requests. Configure a trusted statement source for exact totals.
See the orders guide. No schema change is required.

Native subscription hosts can use `admitStockWaitShipment` to create the
shipment and resume a paid stock wait in one transaction. `stockWaitTimeline`
summarizes an operator case and suggests the next check.

## [1.14.0]

- Publishable on the npm `latest` dist-tag as `1.14.0`, from tag
  `openlup-platform-v1.14.0`.

- Add `@experimental` `createDeclarativeHttpScheduler`, `createPollingWorker`, `ScheduledJobFencing` (`"outer_lease"` / `"self_fenced"` enforcement), `{ preserveOutcome: true }` on `scheduledJobsFromContribution`, `SCHEDULER_CAPABILITIES` / `resolveSchedulerCapability` in `@openlup/platform/kernel`, extended `createScheduledJobHttpEntry` options (`resolveInvocation`, `timeoutMs`, `backstop.readState`), and `createManagedJobRunV3Calls` / `{ protocol: "v2" | "v3" }` in `@openlup/platform/job-ledger`, while defaulting `createNodeHost` scheduler timezone to `"UTC"`.
- Preserve 100% SemVer 1.x behavior and signatures for `createVercelScheduler`, `authorizeCron`, `PLATFORM_BUNDLE_DESCRIPTORS`, `scheduledJobsFromContribution` (default 1-arg form), `createManagedJobRunCalls().finishJobRunV3` (`Promise<void>`), and default `createSupabasePlatformJobRunLedger` calls.

Migration: None; additive TypeScript runtime and port capabilities using existing v2/v3 job-run ledger RPCs.

Use `openlup verify --app ./verification-input.ts --checkout checkout.json --json`
to check an example purchase against matching package versions, installed capabilities, observed
bindings and matching storefront proofs. Existing calls without a selection
keep their previous verification scope. Pass the same checkout goal and trusted
observations to `evaluateStorefrontPublishGate` to require its complete proof set.

An opt-in `schemaVersion: 2` checkout goal verifies a local sandbox selection
with keyed one-time and subscription lines. It requires a matching host
observation, buyer review and PostgreSQL evidence. A mixed order also needs
two settled renewals matching the recurring subset. Install the additive
purchase selection migration before enabling the sample. Existing v1 orders
retain their original interpretation and replay.

When reporting an accepted checkout selection, include the configuration,
lines and any selected cadence. A generic acceptance flag cannot confirm a
different cart. One-time verification checks host acceptance and the required
flows. It does not certify settlement of that exact cart.

Migration: Existing 1.x v1 checkouts remain compatible without changes; stores enabling v2 mixed-order or purchase-selection flows must apply `20261207140011_checkout_purchase_selection.sql` first.

- Add `@experimental` domain `StoreJobDefinition` builders on `@openlup/platform/composition` (`createOutboxDispatchStoreJob`, `createSubscriptionRenewalStoreJob`, `createSubscriptionCareStoreJob`, `createCheckoutRecoveryStoreJob`, `createPromotionClaimSweepStoreJob`, `createPlatformWatchdogStoreJob`, `createJobRunsPruneStoreJob`, `createCustomerDiagnosticPruneStoreJob`, `createEmailHealthWatchdogStoreJob`, `assertHostBudgetMargin`) enforcing single lease ownership, 2s host margins, SQL gap constraints, and 6-fact `policyRefs`, plus additive optional `scheduleId` on `createSubscriptionContribution`.
- Add `@experimental` dunning retry attempt separation helpers (`buildDunningRetryAttemptKeys`, `classifyDunningRetryPrepareTransition`) on `@openlup/platform/subscriptions`.

Migration: No breaking change for existing 1.x `@openlup/platform/composition` or `@openlup/platform/subscriptions` consumers.

Use `activateNativePurchaseGroups` from `@openlup/platform/subscriptions` for
native sandbox orders with several renewal intervals. The first payment,
consent and delivery are shared. Retry registered groups by order ID with
`resumeNativePurchaseGroups`. Existing single-plan integrations keep their
activation function.

Use `orderPurchaseLines` from `@openlup/platform/account-support` to read
the accepted lines from order metadata. For independent renewals,
`AccountOrderSummary.purchaseLines` includes the original `cadenceDays` on
each subscription line. One-time lines and single-plan orders omit it.

Migration: Apply `20261207140014_subscription_purchase_groups.sql`,
`20261207140015_group_delivery_alignment.sql` and
`20261207140016_group_destinations.sql` in order before upgrading readers
and workers, even with new sales disabled. Upgrade every renewal worker
before offering independent intervals. Keep the new readers and workers
when disabling new sales. A simulated group refund only records evidence
in the sandbox.

- Add the `@experimental` `platform_job_runs_prune` migration (`20261207140009_job_run_ledger_prune.sql`) and owner-only `platform_runtime_identity` + `platform_runtime_identity_matches` migration (`20261207140010_platform_runtime_identity.sql`), mirrored into `@openlup/platform/sql` alongside the paired managed forward `20261207140008_managed_job_ledger_fence_prune_identity.sql` (which also pins lease-token fencing and trailing `pg_temp` search paths on managed `platform_finish_job_run` / `_v2` / `_v3`).
- Add `@experimental` helpers on `@openlup/platform/job-ledger`: `JOB_RUN_LEDGER_PRUNE_SQL_URL` (appended as the 4th `JOB_RUN_LEDGER_MIGRATIONS` entry), `prunePostgresJobRuns`, `pruneManagedJobRuns`, `checkPostgresRuntimeIdentity`, and `checkManagedRuntimeIdentity`, while keeping all 1.x ledger interfaces and defaults unchanged.

Migration: Existing 1.x callers need no change. Adopters must apply `20261207140009_job_run_ledger_prune.sql` + `20261207140010_platform_runtime_identity.sql` (or `20261207140008_managed_job_ledger_fence_prune_identity.sql`) first.

- Add `@experimental` versioned `v4` job-ledger migrations (`20261207140017_job_ledger_v4_controls_receipts.sql` and managed `20261207140018_managed_job_ledger_v4_controls_receipts.sql`) enforcing `paused_until` on `v2`/`v3`/`v4`, operator-only pause override, `min_interval_seconds`, auto-reverting `base_runtime_config` + `override_runtime_config` overrides, owner-only `platform_job_config_receipts`, and TypeScript adapters/helpers (`JOB_RUN_LEDGER_V4_SQL_URL`, `protocol: "v4"`, `createManagedJobRunV4Calls`, `computeJobConfigPatchDigest`, `readPostgresJobConfig`/`readManagedJobConfig`, `applyPostgresJobConfig`/`applyManagedJobConfig`, `readPostgresJobConfigReceipt`/`readManagedJobConfigReceipt`).

Migration: Apply `db/platform/migrations/20261207140017_job_ledger_v4_controls_receipts.sql` (or `supabase/migrations/20261207140018_managed_job_ledger_v4_controls_receipts.sql`) before invoking `protocol: "v4"` or the `platform_control_*_job_*` RPC helpers.

- Add the packaged `jobs-catalog.json` artifact covering all nine domain background-job builders (`outbox-dispatch`, `subscription-renewal`, `subscription-care`, `checkout-recovery`, `promotion-claim-sweep`, `platform-watchdog`, `platform-job-runs-prune`, `customer-diagnostic-prune`, `email-health-watchdog`) with default schedules, fencing modes, constraints, and 6-fact `policyRefs`.
- Add the experimental read-only `openlup jobs list|show|explain|doctor` CLI subcommands (`@openlup/platform`) for offline catalog discovery, alias lookup, diagnostic explanation, and `--app` composition health inspection.

Migration: No breaking change for existing 1.x `@openlup/platform` consumers or CLI invocations.

- Add `@experimental` operator change-control subcommands `openlup jobs diff`, `openlup jobs apply`, and `openlup jobs receipt` (`packages/platform/src/lifecycle/openlup-cli/jobsControl.mjs` wired through `jobs.mjs`) with single-instance `--app` resolution, `--approve-digest` binding to canonical `computeJobConfigPatchDigest` payloads, critical-job and `codeLocked` refusal guards, required `--ttl` or `--permanent-base` on runtime config edits, `--dry-run` rollback, `--export-sql`, and receipt recovery.
- Add `@experimental` content-hash CAS (`--expected-digest <sha256|absent>`) and absent-row atomic `INSERT ... ON CONFLICT DO NOTHING` / advisory-locked RPC semantics to `openlup settings apply` and `SettingsHost.apply` (`--export-sql --expected-digest absent` emits a concurrency-safe absent guard), plus `digest` output on `openlup settings diff` `override` observations.
- Add opt-in `policyAuthority?: 'repo' | 'database'` (default `'repo'`) to `examples/neutral-store/` installation seeding, startup drift verification, and scheduled renewal cadence configuration so adopters opting into DB-managed policy edits preserve installed settings across restarts and re-installs.

Migration: Apply `db/platform/migrations/20261207140017_job_ledger_v4_controls_receipts.sql` (or `supabase/migrations/20261207140018_managed_job_ledger_v4_controls_receipts.sql`) before running `openlup jobs diff|apply|receipt` against a database. No breaking change for existing 1.x `SettingsHost` callers or `'repo'`-authority starter configurations.

- Add additive migration `20261207140007_outbox_claim_aggregate_batch.sql` defining `public.outbox_claim_aggregate_batch(text,uuid,text[],text[],integer,integer,integer)` (`SECURITY INVOKER`, pinned `pg_catalog, pg_temp` search path, conditional `service_role` execute grant) for bounded single-aggregate outbox claims with per-aggregate ordering and dormant-type preservation.

Migration: Apply `20261207140007_outbox_claim_aggregate_batch.sql` before deploying callers of `public.outbox_claim_aggregate_batch`. Existing `outbox_claim_batch` callers remain unaffected.

Hosts can supply `beforeRenewalCompletion` to `activateNativePurchaseWithRenewal`
to record acceptance against the actual subscription before the renewal
attachment completes. Keep the write idempotent. A retry can repeat it when
the first acknowledgement was lost.

Use the optional `initialPurchaseIssue` check on `createNativeSubscriptionBinding`
to defer a fresh charge while the original purchase is under review. Return a
safe reason code or `null`. Keep reconciliation available for prepared attempts.

Use `createPostgresCommerceSettlementReadPort` from
`@openlup/platform/commerce/server/postgres` on a dedicated reporting connection
to reconcile up to 100 orders with payment evidence. See Orders for coverage
and account selection. Unknown refund amounts remain explicit.

Tax adapters retain coverage for free shipping while omitting zero-basis shipping
tax positions. Native checkout can require a verified absence of an acquisition
campaign when the trusted host has disabled the initial offer.

Migration: Apply `20261207140021_tax_calculation_posting.sql` before deploying
the updated starter. This adds a service-only read for recovering tax posting
references on replay. Existing calculations and orders stay unchanged.

Harden native commerce, delivery-alignment, and job-ledger SQL routines:

- Fix `subscription_write_purchase_group` so bundle rows set `is_addon = false`
  and non-bundle rows aggregate `bool_or((p->>'isAddon')::boolean)` instead of
  failing with `21000` on Hamilton price-split SKUs.
- Update `catalog_bound_obligations_v2` to validate single-attachment editable
  virtual bundle templates against `subscription_renewal_term_lines` without
  falsely marking them `'unknown'`.
- Add partial index `idx_platform_job_runs_prune_keep` and precompute per-job
  latest `success`/`failed` run protection once in `platform_job_runs_prune`.
- Guard `subscription_purchase_group_links` calls in
  `subscription_delivery_alignment_open_exception_case` and
  `subscription_delivery_alignment_on_delivery` with `has_function_privilege`.
- Fall back to quantity/equal shipping weights on 0-minor items in
  `payment_order_refund_positions` and coalesce `jsonb_agg` so `positions` is
  never `NULL`.
- Lock `subscriptions` before `commerce_orders` and guard bundle
  `subscription_lines` insertion in `subscription_complete_renewal_attachment`.
- Handle active and released `fulfillment_exception` holds in
  `subscription_delivery_alignment_on_group_activation` while preserving the
  monotonic cycle clamp.
- Enforce `read committed` isolation and cap `lock_timeout` at `50ms` in
  `subscription_edit_bundle_template`.
- Read active row count and identity fields in a single statement in
  `platform_runtime_identity_matches`.

Migration: Apply `20261207140019_stab_1_14_commerce_and_job_ledger_hardening.sql`
after `20261207140017_job_ledger_v4_controls_receipts.sql` on native hosts (and
apply `supabase/migrations/20261207140020_managed_job_ledger_prune_and_finish_v3.sql`
after `20261207140018_managed_job_ledger_v4_controls_receipts.sql` on managed hosts).

Harden commerce restore, bundle subscription editing, group price-list resolution,
delivery-alignment precedence, and rolling-upgrade order history reads:

- Guard `createPostgresPackageEditor` and `createPostgresSizedEditor` against
  editing subscriptions backed by a `bundle_template`, mapping
  `subscription_edit_bundle_not_allowed` to HTTP 409 conflict in both preview
  and apply phases.
- Fall through to `catalog_facts_v1` in `resolveNativePurchasePriceList` for
  v1 groups inside mixed v1/v2 multi-interval orders.
- Rank `manual_review` ahead of `protected` in `readDeliveryAlignment` so a
  protected sibling never masks a manual-review case on shared multi-group parcels.
- Guard `public.payment_order_refunds` in `createPostgresCustomerOrderHistoryReadStore`
  against SQL `42883` during rolling upgrades.
- Filter misconfigured choice bundles in `listCheckoutBundles`, validate
  `editWindowHours` and warn on unresolved group price lists in
  `nativePurchaseGroups`, group `readEffectiveBundles` feed rows by bundle ID,
  and document `bundlePricing[].priceReference` input-shape semantics.

Migration: None required.

- Fix `@openlup/platform/composition` multi-population `composeStoreJobs` identity and target resolution (`instanceKey` primary with unambiguous `definitionId` shorthand, rejecting ambiguous `definitionId`, unincluded `overrides`/`replace`/`locked` targets, and duplicate alias-resolved targets), scope `createSubscriptionRenewalStoreJob`'s default `subscriptions-renewal` alias to `population === "default"`, ignore database `activeOverride` values on `codeLocked` entries in `projectStoreJobsDeployment`, emit `cron_cadence_unsupported` in `projectCronManifest` and `evaluateJobHealth` when non-divisor cadences fall back to `"* * * * *"`, reject `NaN`/negative numeric observations, pass `ScheduledJobContext` through all 9 domain builders (stopping prune loops on `signal.aborted`), reuse `prunePostgresJobRuns`, gate `min_host_margin_seconds` on `marginSeconds >= 1`, and enforce `lease` exclusion on `createPlatformWatchdogStoreJob`.
- Fix `@openlup/platform/scheduler` (`summaryFromPreservedOutcome` unwrapping plain-object `OutboxScheduleResult.detail`, `createPollingWorker` `try/catch` callback isolation + `unrefTimers`, `createScheduledJobHttpEntry` `onError` isolation + bounded `backstop.readState()` deadline), `@openlup/platform/lifecycle` (`evaluateBackgroundWorkPublishGate` deduplicated `durationByTier`, missing-duration check under `maxDurationMsByTier`, and `negativeControlPassed === true` filtering for `requiredEffects`), and `@openlup/platform/job-ledger` (export `PLATFORM_RUNTIME_IDENTITY_SQL_URL` and include `20261207140010_platform_runtime_identity` in `JOB_RUN_LEDGER_MIGRATIONS`).

Migration: None required.

Harden `openlup jobs`: support colon-suffixed error lookup in `jobs explain`, cover all `BackgroundWorkPublishGateFinding` and missing composition/scheduler diagnostic codes, reject disallowed flags per subcommand with exit `64`, and catch evaluation errors in `jobs doctor` with structured `exitCode: 74` output.

Migration: None required.

- Add `@experimental` store background-job composition and projection APIs on `@openlup/platform/composition`: `composeStoreJobs`, `projectStoreJobsDeployment`, `projectCronManifest`, and `evaluateJobHealth`, keeping `definitionDigest` static and independent of `asOf` timestamps and code build IDs (`codeIdentityDigest`), preserving migrated aliases and shared effects without invoking handlers.
- Add `@experimental` `@openlup/platform/lifecycle` background-work publish gate APIs: `parseBackgroundWorkVerdict` and `evaluateBackgroundWorkPublishGate` (evaluating store/build/config digests, CI provenance, tier-bound observers, negative controls, required effects, and separate per-tier duration budgets without importing composition or scheduler modules).

Migration: No breaking change for existing 1.x `@openlup/platform/composition` or `@openlup/platform/lifecycle` consumers.

Use `resolveCheckoutBundles` from `@openlup/platform/catalog` to expand each
eligible box into priced physical positions. Retain the purchase keys and
allocations through order placement, reservation and renewal. Use
`createPostgresOrderRefunds` from `@openlup/platform/payments` to reserve
paid positions and reconcile verified provider events before posting tax
corrections.

Migration: Apply `20261207140012_checkout_bundles.sql` and
`20261207140013_order_refunds.sql` in order before deploying account and
operator readers, even with bundle sales disabled. Upgrade renewal workers
before enabling sales. Original SKU-only calls need no new options. For virtual boxes,
pass the expanded keyed lines and server-only `bundlePricing` to the quote
port. Preserve the original and expanded selections in the accepted snapshot.
Keep the optional `vatAllocation` field on a bundle quote so validators use
the same rounding as the invoice. The fixed composition feed excludes
choice offers. Use `listCheckoutBundles` to discover their groups and
pricing rules.
