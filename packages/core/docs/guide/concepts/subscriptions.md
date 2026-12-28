# Subscriptions

Compose subscriptions by separating lifecycle calculations from durable
renewal, recovery and delivery decisions. This page explains which layer owns
each decision and what your host must bind. The pure engine's timing, status
and retry rules are on the [Subscription engine](subscription-engine.md) page.

## Installed subscription boundary

`@openlup/core/subscription` owns pure cycle and payment-clock decisions: its
timing, status and retry rules are described on the subscription engine page.
Use the declarations shipped with your installed package set.

`@openlup/platform/subscriptions` supplies native renewal mechanisms, ports and
PostgreSQL bindings. Constructing a binding does not mount a runner or select a
payment provider. Your application supplies authorization, durable storage,
scheduling and provider bindings, using matching installed `@openlup/*`
versions. Check the installed exports and
[subscription API reference](https://github.com/openlup/openlup/blob/openlup-core-v1.23.0/packages/platform/api/subscriptions.api.md)
before selecting a seam.

The engine returns models and events. Durable admission decides whether a new
renewal may proceed, using stored delivery facts before renewal artifacts are
created. A successful payment is not delivery evidence; the
delivery-alignment boundary, described under "Subscription delivery alignment"
below, owns arrival and persisted schedule alignment.

## Schedule retention messages

Choose one sender for reviews, one for reorder reminders and one for winback.
Before enabling an external automation, stop scheduling its native job and
reconcile pending intents and delivery receipts. The native review job also
runs the follow-up. The `subscriber-retention` delivery control pauses all
native kinds together. It cannot stop an external sender.

After applying `20261219231810_retention_delivery_window.sql`, the native
planner waits for every current parcel to have a delivery timestamp, delivered
status and tracking evidence. It ignores superseded parcels. Count from the
last arrival, even when an order ships in parts.

- Request a review on days 3 through 30. The follow-up requires an accepted
  request and an arrival 14 to 60 days ago. A non-rejected return or active
  support or fulfillment hold blocks it.
- Remind a one-time buyer after 30 days and through day 60. A later paid
  purchase or an active or paused subscription blocks the reminder.

An incomplete delivery creates no intent. If a replacement opens after
planning, the claim rechecks these rules before sending. Inspect the intent's
`refusal` for `source_ineligible`, `consent_missing` or `control_disabled`.
A refusal is terminal for that key. Keep the original key on retries and
reconcile a pending claim with its delivery receipt before resending.

## Exclude cancellation reasons from winback

After applying the native winback exclusion migration, set
`excludedCancelReasonCodes` in the
[subscriber winback policy](../how-to/operate/settings-catalogue.md#subscriber_winback_policy)
to a list of unique, non-empty reason codes from your store. The planner and
the send-time recheck use exact matches against the stored cancellation reason.
A missing reason passes this check. Omit the field or use an empty list to keep
the existing eligibility rules.

## Freeze the edit window at activation

In an extracted starter, pass `show subscriptionCreation.editWindowHours --json`
to its settings script to find the owned edit window.

In 1.2.0,
`activateNativePurchaseWithRenewal` accepts the optional trusted host input
`editWindowHours`: an integer from 1 through 720. Invalid input throws
`subscription_activation_edit_window_invalid` before any database query.
Omission preserves the installed default of 72 hours. Apply the packaged native
`20261123120000_subscription_edit_window_activation.sql` forward before supplying
this input. Opting in requires EXECUTE on both new `_with_edit_window` functions:
the forward grants it to `service_role` where that role exists, and owner-run
self-host installations have it as owner. When the input is omitted, the binding
calls the unchanged predecessor with its existing privileges; an older
installation continues to support those calls.

The value is stored in `subscriptions.edit_window_hours` when the subscription
is created. Existing edit fences read that row. Changing host configuration or
replaying a completed activation leaves existing subscriptions unchanged.
The cutoff is the next cycle instant minus the stored hours: a 72-hour cutoff
closes earlier than a 24-hour cutoff. This input does not change cycle dates,
delivery alignment or renewal admission.

Direct native SQL callers can use
`subscription_activate_from_captured_payment_with_edit_window` with a trailing
integer argument; omission or SQL `NULL` explicitly uses 72, matching the column
default. Existing activation and repair signatures retain their behavior, including the 72-hour
default. The managed checkout activation path is separate and does not expose
this native input.

## Choose the right layer

| Your concern | Owning layer |
| --- | --- |
| Cycle dates, edit windows, lifecycle transitions or payment-clock arithmetic | [Core engine](subscription-engine.md) |
| Types shared by browser and server code | Public core types and `@openlup/platform/subscriptions/contracts` |
| Cancellation offers and managed retention facts in a browser | Experimental `@openlup/platform/subscriptions/retention` |
| Durable attempts, recovery, reservations and provider execution | Server-side mechanisms and injected ports in `@openlup/platform/subscriptions` |
| Delivery protection and stored schedule changes | [Subscription delivery alignment](#subscription-delivery-alignment) |
| Routes, trusted actors, enabled jobs and selected adapters | Your host's composition |

A local re-export of core still calls core. Keep provider and persistence work
in the host's server composition; inspect the selected handler before assuming
it is independent of HTTP transport. Available source and exports do not prove
that a route, job or adapter is enabled in your installation.

Use the retention entry to resolve offers from host policy, validate managed
vocabularies, and read pause durations as calendar-month or day descriptors.
Pass each row from `customer_self_service_account_retention` to
`parseAccountRetentionFacts`. A successful parse preserves the RPC's timestamp
strings in PostgreSQL's JSON format, including historical offsets and infinity
values. It returns a null preview when the RPC supplies no forecast.

## Admit application subscription terms

Your application owns which subscription products, quantities and periods it
sells, alongside its one-time offers. Compose the optional
`admitSubscriptionTerms` callback on `PackageEditQuotePorts` (classic and exact
editors) or `SizedHostPorts`. The platform supplies no business cadence list.
This seam does not derive your offer configuration or UI.

The callback receives `SubscriptionEditTerms`: subscription identity, the full
resulting `base` and `addons` arrays with variant ID, SKU and quantity, plus
`nominalPlanDays` and effective `cadenceDays`. A classic unchanged nominal plan
can retain a longer cadence after delivery alignment. Exact edits use the
host's constraint mapper for the nominal plan, or the selected plan-length
lever. Sized terms use the normalized chosen cadence for both fields because
the sized constraint stores unit count rather than a separate nominal plan.

Keep the callback effect-free. Return normally to admit; throw
`subscription_reprice_terms_not_admitted` to refuse. Check every resulting line,
including unchanged add-ons. It runs after normalization and before pricing,
quote-ledger writes or template writes, even when a sized edit preserves every
frozen price. Without the callback, the existing edit behavior is unchanged.
A quote wrapper alone cannot enforce this boundary: classic also quotes a
comparison baseline, while sized pricing can omit all unchanged lines.

Preview and fresh apply each evaluate current admission. A completed command
instead authenticates ownership, takes the existing command-key lock and
compares receipt identity before replaying its original result. Narrowing
request bounds or withdrawing an offer does not invalidate a matching completed
receipt; reusing its key with a different payload still refuses. Host bindings
must also preserve this order rather than reject a replay using current rules.

Fresh quotes, drafts and editor results admit whole-day cadences from 1 through
3660; see the [cadence limits](../reference/limits.md#subscription-cadence-representation).
Historical transport, stored data and frozen receipts retain integer representation.
The admission limit leaves room for date arithmetic; applications own their
offered periods.
Hosts must check the resulting dates for the selected operation. Since 1.1.0,
native actor and command previews and the edit-quote CHECK admit 1..3660 after
the complete catalogue includes
`20261122190000_subscription_cadence_bound.sql`. Apply the matching package's
complete catalogue before using longer periods.
The public package and exact editors use separate writers.

## Admit account commands

In 1.2.0, compose optional
`admitSubscriptionCommand: SubscriptionCommandAdmission` on
`NativeSubscriptionCommandBinding`, used by `createPostgresSubscriptionCommands`
and `createPostgresSubscriptionCommandStore`. This additive API belongs to the
stable subscriptions and subscriptions/contracts subpaths. Omitting it preserves
native command behavior, including the existing queries and refusal receipts.

Your host authenticates and authorizes the actor before invoking the port.
The port takes the actor/key lock, checks receipt identity and fingerprint,
and returns a completed replay before current admission. For fresh preview
and apply (including apply of a pending preview), it locks the owned subscription
and supplies `action`, nullable `pausePreset` and `reason`, `subscriptionStatus`
and nullable `paymentBlocker`. Payment facts follow account projection precedence:
open dunning is `payment_blocked`, otherwise expired dunning is `payment_expired`,
otherwise failed/retry-scheduled cycles are `payment_failed`, otherwise null.
Native skip/slide names map to `skip`/`slide`; native bundle and add-on edits map
to `edit_future_terms`.

Use READ COMMITTED in `withTransaction`. Payment facts are read in a separate
statement after the subscription lock is acquired, so they include a dunning
case committed while the command waited. PostgreSQL also gives READ UNCOMMITTED
these statement snapshots. REPEATABLE READ and SERIALIZABLE retain the older
transaction snapshot; fresh admission throws
`subscription_command_admission_isolation_unsupported` before the callback or
writes. Completed receipt replay still returns before this isolation check.

Return normally to admit or throw an error with a named application code to
refuse. The error propagates through the transaction, before host term translation,
pricing, quotes, receipts, events or other durable writes. Keep this callback
effect-free: evaluate the supplied facts and owned static data only. Do not
authorize, read mutable state, perform provider I/O or write anything. Native
authorization, lifecycle state, in-flight payment and delivery-alignment fences
remain unconditional; admission cannot relax them.

A narrowed action list or removed pause preset still permits a matching
completed receipt to replay its stored result. Changed payloads conflict before
admission. Apply current policy to fresh work, without rewriting existing
obligations. Expose the same owned choices in your account UI; hiding a control
alone does not enforce command admission.

## Lifecycle in durable storage

The [engine status matrix and dunning continuity](subscription-engine.md#the-status-matrix-and-dunning-continuity)
define the recurring lifecycle. Storage can have additional states and duties:

- The managed schema also admits `pending_activation` to `active`,
  `activation_failed` or `cancelled`. Reopening `cancelled` to
  `pending_activation` requires a recorded `subscription.activation_abandoned`
  event. `activation_failed` is terminal. Invalid status updates return
  `subscription_invalid_status_transition`.
- The native PostgreSQL subscription table admits only `active`, `paused` and
  `cancelled`. It cannot store `completed` or provisional activation states;
  its lifecycle functions check source state rather than using the managed
  transition trigger.

Managed restarts require customer confirmation of charge timing. Win-back also
clears the end date and cancellation reason, refuses a locked cycle and
increments the template version. Historical non-payment recovery verifies a
method is chargeable unattended, closes the old case and skips every
uncollected cycle. These duties are not performed by a pure engine call.

The managed win-back and historical recovery functions assign the requested
instant plus the implementation’s restart lead unconditionally; consult the
[migration owner](https://github.com/openlup/openlup/blob/openlup-core-v1.23.0/docs/platform/DATA_AND_MIGRATIONS.md#native-subscription-commands-n2)
for the durable timing boundary. Unlike the core restart, they do not
preserve a later stored date: a subscription paid through a later date can
therefore receive an earlier next charge on this path. Account for that
limitation when selecting a durable restart.

Durable dunning keeps the unpaid case open and repairable when automatic
retries end. Recovery must converge on valid token redemption, durable method
evidence and the current cycle and attempt before a charge is authorized;
replay must not authorize a second charge.

The native `dunning_lifecycle_handle_failure` entry has no exhaustion-rung
check: a null retry can also come from early class termination. Do not interpret
its exhaustion label as proof that the core exhaustion predicate holds.

Managed first-cycle and renewal refunds settle the financial obligation without
cancelling service, erasing paid-cycle history or emitting
`activation_reversed`. First-cycle order stock release remains separate from
future subscription demand. Existing cancelled subscriptions are not revived.
On the cumulative-refund path, observations need verified signatures and exact
payment-attempt correlation. Equal or older totals have no new refund effect;
the transition to a refunded order emits its notice once. Future hard
reservations and the rolling soft-protection window remain in place, so a
one-time allocation cannot consume that protected demand. Stock waiting retains
active service and the original obligation.

Native reactivation requires trusted charge-timing confirmation, healthy method
and renewal-term evidence; old unpaid cycles stay terminal. The native failure
handler leaves service active, keeps a null-retry case repairable, queues the
final notice and records exhaustion without a pause window or date change. Its
result has `paused: false`, `pauseWindowId: null` and `terminal: true`. Call that
terminal branch only when `isDunningLadderExhausted` holds; early class
termination must leave the case open without invoking it.

## Pause a subscription after failed renewal retries are exhausted

Automatic retry exhaustion leaves service active. If your application policy
requires a pause after failed renewal retries are exhausted, compose
`isDunningLadderExhausted` from `@openlup/core/subscription` with
`createPostgresSubscriptionCommands` from `@openlup/platform/subscriptions`.
`pauseSubscriptionForExpiredDunning` is a compatibility no-op at exhaustion;
it does not implement this policy. A missing automatic setting is not a missing
public command.

In starter releases from 1.0.0 onward, replace
`owned/renewal-policy.ts` with this complete example. Replace the synthetic
subject IDs only after authorizing that subject through trusted application
evidence; actor IDs alone grant no authority. The bounded selection follows the
repository's PostgreSQL witness, `neutralStoreRenewalPolicy.test.ts`.
Keep its default cadence here: [provider-recorded failures](#durable-retry-timing)
do not accept a custom ladder today.

```ts
import {
  pausePostgresSubscriptionAfterExhaustion,
  type createPostgresSubscriptionCommands,
  type SubscriptionQueryExecutor,
  type SubscriptionRetrySchedulePolicy,
} from "@openlup/platform/subscriptions";

// Preserve the owned hook exports that the managed starter imports.
export interface RenewalPolicyInput {
  db: SubscriptionQueryExecutor;
  result: unknown;
  createCommands: typeof createPostgresSubscriptionCommands;
  withTransaction<T>(work: (db: SubscriptionQueryExecutor) => Promise<T>): Promise<T>;
}
export type RenewalPolicy = (input: RenewalPolicyInput) => Promise<void>;

const subject = {
  clientId: "11111111-1111-4111-8111-111111111111",
  subscriptionId: "22222222-2222-4222-8222-222222222222",
};
// Use the effective three-rung policy of the selected renewal driver.
const schedule: SubscriptionRetrySchedulePolicy = {
  revision: "application-renewal-v1", backoffHours: [24, 72, 168],
};

export const renewalPolicy: RenewalPolicy = async input => {
  const candidate = (await input.db.query(
    `SELECT op.id FROM public.subscription_renewal_operations op
      JOIN public.subscriptions s ON s.id=op.subscription_id
      JOIN public.subscription_retry_obligations o ON o.renewal_operation_id=op.id
      WHERE s.id=$1 AND op.scheduled_at=s.next_cycle_at`,
    [subject.subscriptionId],
  )).rows[0];
  if (!candidate) return;
  await input.withTransaction(async db => {
    const outcome = await pausePostgresSubscriptionAfterExhaustion({ withTransaction: work => work(db) }, {
      operationId: String(candidate.id), schedule,
      command: {
        actor: { kind: "customer", actorId: subject.clientId, clientId: subject.clientId },
        subscriptionId: subject.subscriptionId, now: new Date().toISOString(), action: "pause",
        pausePreset: "indefinite", reason: "exhausted_retries", survey: null, saveOffer: null,
      },
    });
    if (outcome.outcome === "refused") throw new Error("pause_policy_command_refused");
  });
};
```

The population lease excludes other renewal passes, not customer recovery.
Use a read-committed transaction. The helper waits on the subscription lock,
then tries to lock the exact dunning case, order and settlement intent. It
rechecks the current cycle and native three-rung exhaustion on the same
connection as the pause. A busy candidate or ineligible state returns
`not_exhausted`. A later invocation can evaluate it again. The helper derives
the command key from the canonical operation identifier. The application still
owns candidate selection and actor authorization. A pause closes recovery,
revokes tokens and terminalizes eligible unpaid artifacts. Refusal escapes the callback, rolling
back both bookkeeping and command receipts. Report it only after rollback.
Replaying a command requires the same key and payload; the command fingerprint
excludes `now`, though keeping it stable is a sensible application choice.
A repeated call with the original operation, actor and unchanged command replays the prior receipt. A different operation cannot replay that receipt.

Runnable proof from the repository root (with the contributor PostgreSQL
prerequisites): `node scripts/test-hosted.mjs neutralStoreRenewalPolicy.test.ts`.
It covers exhaustion, exact command replay, concurrent recovery/recheck and
refusal rollback. Repeat these witnesses for your selection and policy.
A hook exception fails the job; previously committed native work remains.
The released 0.43.0 starter lacks this hook. See
[compose post-renewal policy](../how-to/build/customize-the-starter.md#compose-post-renewal-policy)
for candidate selection and scheduling; the default hook is a no-op.

## Select fresh and recoverable renewals

Native PostgreSQL uses the normal renewal page for new cycles and for existing
operations whose claims have expired. When both groups have work, a page with
room for two or more cycles includes each group. Within each group, eligible
cycles are selected by when they became ready and by their scheduled cycle.
A group with spare capacity yields its slots to the other group. Settlement
continues through the recorded operation and its prepared attempt after a lease
expires.

For managed renewal reporting, pass the returned attempt status or a normalized
row error to `classifyManagedRenewalPayment` from
`@openlup/platform/subscriptions`. Report attempts prepared without a recorded
acknowledgement, attempts acknowledged by the provider, and settled attempts
separately. These counts can coexist with the legacy `charged` or `failed`
outcome. Use the established renewal rules for charge admission.

If a prepared attempt returns `awaiting_provider` with
`settlement_channel_not_configured`, restore the original channel and its
read access. The provider may have accepted payment before the worker received
a reply. Resume the same operation after its lease expires. Use the settlement
intent to find the external attempt and reconcile its outcome. Keep an
unresolved charge pending. A contradictory observation requires reconciliation
against the original evidence before any further financial action.

## Durable retry timing

The [retry ladder](subscription-engine.md#the-retry-ladder-terminates) uses delays
after each preceding failure. `[24, 72, 168]` hours means retries on days 1, 4
and 11 after the initial decline if each runs and fails when due. Days 1, 3 and
7 use `[24, 48, 96]`:

| Failure-recording path | Timing used |
| --- | --- |
| Fresh failures through `createPostgresRetryLifecycleBinding` or `createNativeRetryDriver` | Trusted `retryCadence.backoffHours`; the starter's `host/renewal-sandbox.ts:composeRenewalSandbox` passes `retryBackoffHours` to this driver. `createPostgresRetryStore(db, cadence).applyFailure` calls the four-argument SQL overload. |
| Provider-recorded renewal failures through `payment_provider_result_apply` | Accepts an optional 3-rung `p_cadence` (`{"backoffHours":[h1,h2,h3]}`) via `PostgresPaymentTruthOptions.retryCadence` in `createPostgresProviderPaymentControlPort`, forwarding to the four-argument `subscription_retry_apply_failure`. Omitting `p_cadence` (or calling the 11-argument overload) reads `subscription_retry_schedule` from `public.commerce_settings` via `subscription_retry_schedule_read()`, defaulting to `[24, 72, 168]` when absent and failing closed with `22023` when malformed; three-argument `subscription_retry_apply_failure` reads the same installed policy. Replaying an already-recorded failure receipt keeps its originally pinned schedule. |

Sandbox observation recording is separate from provider-result recording;
configuring the starter sandbox does not establish provider retry timing.
The current definitions are `payment_provider_result_apply` and three-argument
`subscription_retry_apply_failure` in
`20261126020000_settings_wave2_retry_schedule_and_decline_timing.sql` (updating
`20261124150000_native_provider_retry_cadence.sql`), and four-argument
`subscription_retry_apply_failure` in
[`20261109100000_subscription_retry_resume.sql`](https://github.com/openlup/openlup/blob/openlup-core-v1.23.0/packages/platform/sql/20261109100000_subscription_retry_resume.sql).
Verify your selected catalogue or applied prefix with the
[current-definition lookup](../upgrade/database-migrations.md#find-the-current-function-definition).

Adopters can configure 3-rung timing (`retryCadence.backoffHours` with length 3)
for both direct and provider-recorded native failure paths. The database's
attempt-four exhaustion guards (`retry_attempt >= 4`) and the source starter's
`starter_database_retry_budget` require exactly three rungs; variable rung counts
remain out of scope for 1.x.
Neither a custom cadence nor receipt replay removes the `hard_do_not_retry` stop. Browser
request data cannot configure timing. Managed dunning, recovery and due-list
guards retain their fixed exhaustion threshold; custom core timing does not
alter them. Evaluate pause exhaustion against the ladder that actually recorded
the failures.

Native case opening locks the subscription and requires it to be active with
a `payment_pending` cycle before case or notice writes. A terminalized unpaid
cycle stays fenced after resume or reactivation. The refusal is
`subscription_dunning_subscription_cancelled`.

The renewal admission hook accepts the runner's `occurredAt`; a direct caller
that omits it uses the decorator's clock. Only native delivery-admission denials
return `deferred` before reservation/preparation, without a terminal refusal
write. The operation stays claimed until lease expiry before the same schedule
is offered again. Static terms refusals remain terminal.

With the native renewal attempt isolation forward installed, an open payer
session on the same cycle blocks a new unattended charge. The retry decision
reports an unconfirmed outcome while the session is open. Reconcile the
session before retrying. A verified payment takes precedence over a refusal.
Closing an unpaid session leaves the original retry date and method checks
in force. The subscription stays active.

Only an unattended charge can authorize or use an automatic retry. A failed
payer session requires reconciliation. Once the platform has prepared an unattended
charge or recorded its retry obligation, an imported payer attempt cannot
replace the active automatic attempt. A provider-facing import then requires
an explicit unattended flow. A blocked preflight keeps its receipt without
changing the active attempt.

If a worker stopped before preparing a charge, recovery can save a temporary
attempt while it checks the provider. This row alone does not grant retry
authority or protect the active pointer from an import. An unresolved
attempt still blocks a new charge. For a customer repairing a method,
use the separate setup flow described below.

### Check tax evidence before retrying a US renewal

US net renewals stay manual by default. The experimental
`verifyRenewalTaxProbe` in the tax adapter checks two final
quotes on the server. Use it only after confirming that prior payments cannot
settle. Keep the original request key and change only the tax instant. Supply
the latest independently authenticated tax attestation for the fresh calculation,
its current input digest and the approved capture and posting margins in
milliseconds. A provider observation at one instant cannot establish a future
interval. Without that independent proof, pass `null` and keep the case on hold.

A `verified` result supplies exclusive capture and posting deadlines for a
fee-free USD test renewal. It grants no collection authority. Keep the
obligation, current method, scheduling and sale checks in the worker. A
`held` result requires review of the quote, profile, coverage, validity or
time window. Each component needs a retained assessment with a consistent tax
reason through every discount step. A taxable assessment also needs a rate.
Keep free shipping on hold if its assessment was lost, even for an exemption. Allow a full
posting second before expiry even with smaller margins. Never extend the
interval from the provider expiry alone.

### Recorded-method recovery

A fresh usable recorded method can accelerate an existing automatic retry.
Exhausted or stopped work requires recorded token authority for the current
case, cycle and retry rung. A method update alone cannot grant that authority
or reset the retry budget. The host still supplies the recovery routes and
provider composition.

Before dispatch, repair authority may bind a different usable method. Dispatch
freezes that binding. A later automatic rung reads its currently recorded usable
method without changing the earlier dispatch binding. Collection, linking and
scheduling neither settle money nor pause, resume or cancel service. Method
health and setup processing are described under
[saved payment methods](payments.md#saved-payment-methods).

## Timed pauses

`createPostgresSubscriptionAutoResume` exposes `run(limit, now)` for a trusted
host-scheduled job. It selects due finite pause windows without taking rows
another worker has locked. Indefinite windows remain paused.

A window is skipped when method health, cadence, next date or recurring lines
are missing, recovery is open, any cycle is uncollected, or the upcoming date
already has a paid cycle. Orders in `paid`, `fulfillment_pending` or `fulfilled`
also block when linked to that next date. An order without a cycle blocks only
while its renewal operation or activation is unfinished. Completed operations,
completed activations, past paid cycles and cancelled orders left by pause
closure do not keep the pause open.

A skipped window remains available for the next tick; skipping alone does not
make the result's `ok` false. On resume the stored date moves by the actual
pause duration, clamped to execution time. The window closes and records
`subscription.system.auto_resume` under `subscription_auto_resume:<window>`
with the resulting date and eligibility policy.

Pause reminders use the same duration shift, clamped to the window end, for
`nextDeliveryAt` and `resumeAt`, including reminders read from the retained
ledger. The lifecycle dispatcher uses the resumed confirmation. The host owns
scheduling, enablement and job execution records. Manual resume has its own
cadence policy; neither path records delivery arrival or replacement
confirmation.

Unlinked orders count as unfinished while renewal is `claimed`, `reserved` or
`attempt_prepared`, or activation is `provisional`. Completed renewal
(`succeeded`/`refused`) and activation (`active`/`compensated`) no longer block.
Native shipment updates do not advance the order past `paid`, so past paid
cycles alone cannot prevent timed resume.

## Resume a paid renewal after a stock shortage

Use `stockWaitHealth` from `@openlup/platform/subscriptions`
to compare authorized evidence with your existing alerts. Pass the same
observation time to both checks. The function returns one result per input
row in order and a separate stalled count. A secured case without a block
reason can have `healthy: false` without counting as stalled. Keep your alert
policy unchanged when comparing results.

```ts
import { stockWaitHealth } from "@openlup/platform/subscriptions";
import type { StockWaitReadProjection } from "@openlup/platform/subscriptions/contracts";

export function compare(rows: readonly StockWaitReadProjection[], at: Date, alerted: number) {
  const { stalledCount } = stockWaitHealth(rows, at);
  return { stalledCount, alerted, agrees: stalledCount === alerted };
}
```

Check the [symbol exceptions](../reference/maturity.md) separately for
the projection, database reader, admin page, operator summary and timeline.
Import `createPostgresStockWaitReads` and `stockWaitTimeline` from
`@openlup/platform/subscriptions`. For a native subscription, set
`graph: "native"` in `options` and supply the `withReadSnapshot`,
`authorizeOperator`, `authorizeEvidence` and `readOwnedAccount` callbacks.
Use `createPostgresStockWaitReads(options).listAdmin` to fetch the authorized
operator page. Pass a case from the page to `stockWaitTimeline` to see its
recorded milestones and next review step.
The timeline grants no write permission. Keep the case and order IDs together.

- For `check_inventory`, check the shortage and let the renewal worker reserve
  the frozen basket. For `review_block`, investigate the independent block first.
- For `reconcile_payment`, check the original payment attempt before acting.
  A reservation alone cannot establish payment.
- For `review_shipment_admission`, check that the host allows fulfillment.
  Use `createPostgresFulfillmentShipmentSpinePort` from
  `@openlup/platform/fulfillment` as `shipmentPort` for local writes only.
  If the native shipment has yet to be created, call
  `binding.admitStockWaitShipment({ caseId, orderId, portKey, shipmentPort })` on the result of
  `createNativeSubscriptionBinding`. Supply the configured shipment port key.
  The transaction creates the shipment, checks settlement, consumed stock and
  holds, and records the resumed case and its notice together. Retry the same
  arguments after a lost response. If another workflow already admitted the
  original shipment, use `binding.realizationAdmitted(orderId)` instead.
- For `check_delivery`, follow the shipment through delivery alignment.
  Admission does not attest arrival or trigger another charge.
  A closed case has no next step.

## Subscription delivery alignment

An active subscription must not start a new renewal while its preceding
unsuperseded delivery is outstanding. Delivery admission records durable
protection before cycle, order or payment artifacts. Existing-cycle retries
retain their recovery authority; they are not new renewals.

A late arrival can extend the next cycle to the delivery instant plus the
stored cadence. The persisted date uses `GREATEST` with the existing date, so
alignment never brings the cycle earlier or stacks deliveries. For split
shipments, automatic alignment uses the latest durable arrival time after no
unsuperseded parcel remains outstanding. Payment timestamps and status text
alone cannot establish arrival.

A replacement stops its predecessor from counting as outstanding through the
replacement link. It does not invent a delivery timestamp for the lost parcel.
The latest unsuperseded replacement remains outstanding until it reaches the
customer, even after dispatch.

An approved return or refund is not proof of delivery. Request an exchange
separately. The native replacement command requires an eligible paid order
and refuses an order already marked refunded. A partial refund does not
select the contents of a replacement parcel.

When a parcel arrives after an earlier delivery already aligned the same
order, a linked exchange in `auto_align` can extend the next cycle again.
An earlier shadow observation does not stop that extension. A case that
already captured protection keeps its original mode. Explicit confirmation
of receipt also settles observed parcels covered by that confirmation.
The earlier decision remains in the history. Only current parcels count
toward the last arrival. For example, with a 28-day cadence an exchange
delivered on September 8 can move October 2 to October 6. Replaying either
arrival leaves October 6 unchanged. An open dunning case requires review.
The fulfillment read reports an outstanding exchange before the next
admission check. Use renewal admission itself to decide whether to charge.

Use the trusted service operation
`subscription_delivery_alignment_confirm_replacement` only to attest that a
substitute actually reached the customer when durable delivery evidence cannot
record it. `aligned` means arrival happened. Confirmation uses its own instant
plus cadence under the same later-only clamp. Replaying an aligned case returns
the stored schedule without adding another cadence. Confirmation covers the
parcels present for that order and subscription at confirmation time. A later
replacement needs new evidence. For older confirmations without a parcel
list, only an exact shipment match counts. A transaction can start before
confirmation and insert a parcel afterwards. Unmatched replacements remain
outstanding until delivery evidence or a new explicit confirmation covers them.
Renewal admission honors that evidence when another parcel in the same order
is exchanged again. Every current parcel still needs its own coverage.

Ordinary case resolution
returns `subscription_delivery_alignment_release_would_strand` while an active
subscription still has an unsuperseded, undelivered parcel, leaving protection
and the schedule unchanged.

### Control modes

Select the native control through
`public.subscription_delivery_alignment_set_mode`. An invalid value returns
`subscription_delivery_alignment_invalid_mode`.

| Mode | Effect on new cases |
| --- | --- |
| `off` | No new delivery protection. Native migration default |
| `shadow` | Records observations without blocking renewal or automatically changing the schedule |
| `protect` | Blocks renewal for outstanding delivery; eligible arrival releases protection without automatically shifting the date |
| `auto_align` | Blocks renewal and automatically applies the later-only date shift after eligible arrival |

Check the effective mode on the intended native database with
`SELECT public.subscription_delivery_alignment_get_mode()`. The
[starter requirement](../how-to/build/customize-the-starter.md#require-automatic-delivery-alignment-for-new-purchases)
controls acceptance of new purchases. Removing it does not switch off the
database control. The separate managed installation seeds a missing control
row with `auto_align` and preserves an existing choice. The native exchange
behavior described above is not a guarantee of managed parity.

Existing cases retain captured protection after a control change, including a return to
`off`. Arrival with open dunning, later renewal artifacts or missing cycle
correlation can require manual review instead of automatic alignment.

In `protect` or `auto_align`, the host must call
`subscription_delivery_alignment_admit_renewal` with subscription, scheduled
instant and server-owned observation time before inserting the new cycle.
Compose a direct renewal store with
`withNativeDeliveryAlignmentRenewalAdmission`; `createNativeSubscriptionBinding`
already uses that decorator. It preserves the store's static terms check and
stops on malformed admission. An insertion without the admission proof refuses
with `subscription_delivery_alignment_admission_required`; a mismatched date
refuses with `subscription_delivery_alignment_stale_schedule`. Keep new-case
control at `off` or `shadow` until admission is composed.

In enforcing modes, paid history without activation or renewal correlation,
such as imported cycles, holds due renewals for manual review. Inspect that
history before changing modes. These controls require the complete installed
database catalogue and host bindings; exporting a function does not activate
them.

A locally cancelled, undelivered and unsuperseded parcel still blocks new renewal
in enforcing modes. Local cancellation creates no alignment hold or exception
event and does not block the order's other parcels. An existing fulfillment
exception hold can open an alignment case only for an active subscription's
paid cycle while control is enabled. One-time orders open no case, and an
exception case never pauses service. Existing-cycle retries bypass new-cycle
admission and neither mint nor consume its schedule-bound, single-use receipt.
Unordered paid history needs manual review; other uncorrelated cycles also
prevent automatic arrival alignment regardless of scheduled date.

A due renewal also waits when its last paid order has no parcel. This hold ends
in one of two ways. When the last outstanding parcel of the order arrives, the
case settles like a protected case: `auto_align` moves the next cycle to the
arrival plus the cadence, never earlier, and `protect` keeps the date. Open
dunning or an existing later cycle still needs an operator. When the order can
never be sent, an operator calls `subscription_delivery_alignment_resolve_case`
with the case, a resolution and a note as the service role. The release admits
renewals until a later order is paid or a parcel is created for this one. The
release itself does not move the date. If a due renewal waits for that parcel
again, its arrival can. A release is refused while an active subscription has an
undelivered parcel.

## Native payment truth and review

The native payment descriptor supports truth, settlement, later-only cycle
alignment, durable prepared-attempt storage, method setup, absence reopening
and cumulative refunds with the complete installed database catalogue.
Provider execution and method collection require explicit host bindings;
absence auto-reopen remains default off. Sandbox-attempt storage is a separate
capability. Refunds settle money without cancelling service.
A descriptor alone does not establish installed schema readiness.

Capture against a cancelled order remains `captured` and `open` with
`review_required` application status. It does not settle the order, reopen it
or create a refund/fiscal reversal. Sweep skips review-marked events and
reconciliation keeps them unapplied; readback exposes the marker. Recovery-notice
contention can still roll capture back; redelivery converges after contention
clears, without an automatic retry dispatcher.

Operators find review-marked events with the read-only query on the
[data and migrations page](https://github.com/openlup/openlup/blob/openlup-core-v1.23.0/docs/platform/DATA_AND_MIGRATIONS.md#module-catalogues-and-installed-histories),
run through an authorized native PostgreSQL session; pass a returned event ID to
the truth port's `readEvent` for details. The query records no review decision
and no money or order transition.
