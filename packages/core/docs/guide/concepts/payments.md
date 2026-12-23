# Payments

Use canonical payment facts to decide whether a purchase has been paid and what
the customer needs to do next. Keep the payment intent, an individual attempt
and a saved payment method distinct.

## Canonical status

A payment intent records the local payment obligation and its money; an attempt
records an execution against that intent. Their statuses come from
`PaymentIntentStatus` and `PaymentAttemptStatus` in `@openlup/core/payment`.
A provider's status belongs at the adapter boundary: verify its evidence,
translate it into a neutral outcome, then apply the payment domain's transition
rules. Never use a provider status directly to settle local state. A provider
string alone establishes neither the active local attempt nor matching money,
and it bypasses the rules that protect an already recorded success.

The verified ingress maps normalized money events as follows:

| Event | Local result |
| --- | --- |
| `payment.succeeded` | `succeeded` |
| `payment.failed` | `failed` |
| `payment.refunded` | `refunded` or `partially_refunded`, according to refund evidence |
| `payment.disputed` | `disputed` |

`payment.requires_action` is a request for customer action, not settlement.
Method registration and other `setup.*` events do not apply a money result.
A browser return or provider silence never proves payment. Readback must identify
the exact attempt and expected money; timeout, truncation or indeterminate
evidence remains `unknown`, which does not authorize another charge.

`applyProviderPaymentEvent` checks that the attempt belongs to the intent and is
its active attempt, refusing `wrong_attempt` otherwise. Asserted currency or
charge-amount mismatches return `currency_mismatch` or `amount_mismatch`.
An illegal transition returns `invalid_transition`. This core function computes
a decision; the application must persist it and the event identities used to
recognize repeats.

Ordering follows the payment rules, not arrival order. An event ID supplied in
`seenProviderEventIds` yields `noop` with `duplicate_provider_event`. A matching failure
after success, refund or dispute is ignored. Matching late success can recover
a failed or expired intent as `late_success_recovered`; success after a cancelled,
refunded, partially refunded or disputed intent refuses `terminal_intent`.
Failure and expiry therefore do not mean that a later positive payment fact can
be discarded.

Refunds require a prior successful intent (`refund_requires_success` otherwise).
The default verified ingress also requires refund kind, payment identity,
positive money and currency before applying a refund result. The normalized
refund observation carries the original money and a stable operation identity;
missing evidence must not be guessed into a full refund.

The payment transitions exported from `@openlup/core/payment`
(`transitionPaymentIntent`, `transitionPaymentAttempt`,
`applyProviderPaymentEvent`) and the
[verified evidence contracts](https://github.com/openlup/openlup/blob/openlup-core-v1.17.0/packages/platform/src/payments/contracts/evidence.ts)
define these separate boundaries. Other commerce domains have their own status
types; do not substitute payment statuses for them.

Retain bounded diagnostic evidence inside the adapter and map provider facts
once; diagnosis must not weaken transition refusals or allow late evidence to
regress a terminal canonical fact.

## Dispatch and settlement

`PaymentExecutionEnvelope` separates an attempt outcome from dispatch evidence.
An attempt can be `sent_to_provider`, `requires_action` or `processing`;
execution does not itself report terminal money success. A synchronous decline
carries a neutral refusal. It does not by itself prove that dispatch never
happened: only `notDispatched` with exact `before-dispatch` evidence makes that
claim. An uncertain dispatch stays `unknown`.

A redirect or client-confirmation handoff tells the host how to continue the
interaction, not whether money settled. Client-confirmation payloads and customer
authorization are transient secrets: do not persist, log or fingerprint them.
Keep only explicitly redacted diagnostics. See the
[execution contract](https://github.com/openlup/openlup/blob/openlup-core-v1.17.0/packages/platform/src/payments/contracts/adapter.ts)
and [idempotency](idempotency.md#idempotency-contract) before retrying an attempt.

For a new settlement, the native PostgreSQL payment owner requires durable
evidence of the captured amount and currency for the active attempt. If
reconciliation records `provider_capture_amount_unconfirmed`, update the
authenticated success readback to report the provider-collected amount and
currency with `capturedAmountBasis: "provider_capture_v1"`. Set this field
on verified success webhooks only when they report the provider-collected
amount. Keep this attestation outside the webhook fingerprint and deploy the
updated adapter with the migration. Reconcile pending historical events through
an authenticated readback before applying a new settlement.

- Version 1.2.0 settled a `payment_intent.succeeded` webhook on the requested
  `amount` when it differed from `amount_received`. Version 1.3.0 routes those
  successes to review.
- On the native rail, receipts completed under released versions are
  acknowledged as before. The managed binding has no completed-receipt lookup.
  Redelivery of a conflicting success returns 409 and changes no payment state.
- Evidence is available in the 409 response and the original event the provider
  retains and redelivers. The host's operational-event recorder also receives
  the evidence. The native binding defaults to a no-op and the managed binding
  uses the configured recorder. OpenLup keeps no durable review record for a
  refused webhook.

### Read why a verified webhook failed

An unexpected failure while OpenLup processes a verified webhook returns 503 so
that the provider retries it. Each such delivery also records one
`provider_payment_webhook_failed` event. An ingress composed with its own
`operationalEvents` recorder receives the event there, and so does a PostgreSQL
rail composed with one. Every other host, including the starter, writes it to
the server error log.

| Field | Meaning |
| --- | --- |
| `eventType` | Which normalized event failed, or `null` when it failed before the event was normalized. |
| `stage` | The last step that started before the failure. A check that decides whether an optional step runs belongs to the step before it. For example `event_ingest`, `result_apply` or `after_processed`. |
| `reason` | A fixed code, for example `tax_transaction_commit_failed:tax_reference_conflict` or `database_unavailable`. |

The list covers known errors of OpenLup's own webhook steps. If your adapter
wraps a database error, attach the original as `cause` so that it can be named.
The innermost known error, up to eight levels deep, gives the reason.
`unclassified` means any other error, including one from your own code. A refused
connection counts as `database_unavailable` even when your own code called
another service, so read it together with `stage`. Use
`stage` to find the step, then repeat the delivery in a development environment
with logging in your own code for that step. The event never carries the error
text, an event or payment identifier, a configured name or customer data. If you
run several providers, give each ingress or PostgreSQL rail its own
`operationalEvents` recorder to tell them apart.
After you fix the cause,
have the provider deliver the event again and check that the delivery returns 200.

### A payment that could not start

When a payment cannot start, the PostgreSQL rail records one
`provider_payment_start_failed` event. It goes to the rail's `operationalEvents`
recorder, or to the server error log without one. The rail still throws the same
error or returns the same result.

| Field | Meaning |
| --- | --- |
| `stage` | `validate`, `scope`, `prepare`, `dispatch` or `finalize`. After `finalize`, check the provider: the payment may exist there. |
| `reason` | A fixed platform or database code, a code from your adapter's `refusalCodes`, or `unclassified`. A provider that cannot be reached is `dispatch` with `unclassified`. |
| `purpose` | `initial`, `renewal-unattended` or `recovery`. |
| `attemptId` | The prepared attempt, or `null` if there is none yet. |

A result with `notDispatched` is recorded, also when the provider answered and
opened no payment. A decline of a payment that exists at the provider, and a
repeat of an attempt that is already running, are not recorded.

A verified payment can also match no order, name another attempt, or arrive
after the order is closed. The webhook then returns 200 and no order changes.
It returns 503, and the provider repeats the event, when your lookup of a saved
method's owner fails or your recorder throws.
An event without the provider's time is only stored; no line points to it.
Without a recorder, the server error log gets one line with the event's name,
its type and `evidenceId`, the row in `payment_provider_attempt_evidence`. That
row holds the provider's payment id. Check there whether to refund the payment.
A recorder does not receive a payment held for manual review; read those from the
attempt, as described below.

When the order is cancelled or expired, the same owner retains a verified late
capture for manual review. Authorized verification and recovery report
`manual_review`, and the reconciliation worker stops claiming the attempt
once the decision is recorded.
The review leaves the order closed and prevents payment-success hooks from
running. Read the attempt through the native PostgreSQL rail to inspect its
`captureReviewRequired` flag.

Invoice comparison distinguishes an observed zero from a missing captured
amount. A configured amount can identify a mismatch when a capture readback is
missing. An equal configured amount leaves the capture readback unavailable.

0.42.0 added `createPostgresProviderPaymentRail` in
`@openlup/platform/payments` and `createPostgresProviderRenewalBinding` in
`@openlup/platform/subscriptions`. With the complete native catalogue, an
explicit card provider host composition binds committed prepare/finalize, signed
ingress, method registration, attributed dunning and refund evidence. Pass the
renewal binding's `composeWebhook` into the payment rail and select its lifecycle
and retry ports together. The default starter keeps its sandbox selection.

Before original renewal dispatch, any recorded method makes the addressed
reference strict: it must be the subscription's current active recorded method,
belong to the client and match the recorded customer. Method refusals precede
provider admission and I/O. Original renewals without a recorded reference retain
their existing path; this does not create or reconstruct a method row.

A finalized `requires_action` attempt replays its persisted SCA refusal through
the renewal refusal owner, using the original execution key and durable prepared
instant. It records one failure rung and attributed case without another provider
call. The card provider readback supplies no occurrence time. Other unresolved
attempts remain ambiguous until
timestamped evidence arrives; receipt time never becomes provider time. Verified
webhooks retain the first receipt separately, settle the exact active attempt
and complete native renewal/recovery bookkeeping with the same settlement key.
Untimestamped evidence retains a null native source occurrence and returns no
occurrence instant, including on replay; HTTP receipt and database recording
times remain separate. Superseded or unresolved success deliveries reach the
native exact-attempt refusal and are acknowledged without financial effects.
Attribution stays as recorded at ingestion: an unresolved event remains unresolved
when redelivered after finalization, even if its remote handle now matches the
active attempt. Finalization does not retroactively authorize that event.
Search uses the exact local intent and at most two results. Multiple matches
refuse; zero matches never authorize another charge. Absence auto-reopen stays off.
Offline PostgreSQL witnesses establish this composition, not live activation.
Historical ingress without the durable receipt envelope refuses
`payment_event_receipt_unavailable` before recovery bookkeeping. Inspect the
original provider event and reconcile with verified time through the native
control/reconciliation ports; never reconstruct missing facts from a healthy label.

## Saved payment methods

With the complete native database catalogue installed, the host can select
`createPostgresPaymentMethodSetup` from `@openlup/platform/payments`. It checks
subscription ownership before provider calls, reuses a recorded customer and
uses stable customer and setup request keys. The host supplies authentication,
customer creation and the selected adapter's method port. Importing the package
does not select this lane or mount account and recovery routes.

Verified setup processing records the reusable method before applying lifecycle
facts, scheduling an eligible retry and closing the setup event. Collection and
linking alone prove no payment and do not change subscription service. See
[recorded-method recovery](subscriptions.md#recorded-method-recovery) for the
separate authority required to retry a charge.

Read-time method health and unattended chargeability are separate decisions.
An expiring method can remain chargeable until expiry. A historical healthy
label or mirror without recorded reusable evidence returns
`method_ref_not_recorded`; sandbox method evidence supplies no provider method
evidence. Provider collection and recorded health alone do not establish a
provider renewal journey; select the payment and renewal compositions together. The [starter limits](../reference/limits.md#purchase-composition-boundaries)
describe its available payment actions.
