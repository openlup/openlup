# Subscription workflows

Status: maintainer page: how to change OpenLup. Reader guidance lives in the [OpenLup guide](../../packages/core/docs/guide/README.md); sections marked "Evidence" are frozen historical records.
Audience and purpose: contributors following subscription behavior from its
owner to an internal decision, durable boundary and falsifier.

These paths explain source structure. They do not establish mounting, profile
availability, a passing test or a hosted installation. Use the
[subscription reference](SUBSCRIPTION_REFERENCE.md) for the bounded disposable
profile and [canonical contracts](CANONICAL_CONTRACTS.md) for public invariants.

## Choose the right layer

Moved to [Subscriptions](../../packages/core/docs/guide/concepts/subscriptions.md#choose-the-right-layer).

| Question | Start here |
| --- | --- |
| Where does pure lifecycle behavior change? | [Core engine contract](../../packages/core/docs/SUBSCRIPTION_ENGINE.md) and [core subscription exports](../../packages/core/src/subscription/index.ts) |
| Which contracts can browser or other domains share? | [Shared subscription owner](../../src/domains/subscription/README.md) |
| Which ports, leases and durable decisions surround the engine? | [Server subscription owner](../../server/domains/subscription/README.md) |
| Who turns delivery evidence into a schedule decision? | [Delivery-alignment contract](CANONICAL_CONTRACTS.md) and [protection path](#protect-delivery) |
| What does a selected host actually compose? | Its route registry, capability contract and adapters; [runtime boundaries](RUNTIME_AND_SELF_HOSTING.md) |

The `subscriptionEngine*.ts` and `cycleHardening.ts` files under
`src/domains/subscription` forward to `@openlup/core/subscription`. A local import
through those shims still reaches core. Server services orchestrate persistence
and providers through ports. Some existing server handlers retain HTTP types;
inspect the specific unit before claiming transport independence.

## Lifecycle and retry

Moved to [Subscriptions](../../packages/core/docs/guide/concepts/subscriptions.md#durable-retry-timing), [Subscription engine](../../packages/core/docs/guide/concepts/subscription-engine.md).

| Decision | Implementation | Tests to inspect |
| --- | --- | --- |
| Cycle and edit-window calculation | [subscriptionEngineCore.ts](../../packages/core/src/subscription/subscriptionEngineCore.ts) | [subscriptionEngine.test.ts](../../packages/core/test/subscriptionEngine.test.ts) |
| Lifecycle transition, pause or resume | [subscriptionEngineLifecycle.ts](../../packages/core/src/subscription/subscriptionEngineLifecycle.ts) | [subscriptionStatusTransitions.test.ts](../../packages/core/test/subscriptionStatusTransitions.test.ts), [subscriptionDunningPause.test.ts](../../packages/core/test/subscriptionDunningPause.test.ts) |
| Record payment without compressing the paid cycle | [subscriptionEnginePayment.ts](../../packages/core/src/subscription/subscriptionEnginePayment.ts) | [subscriptionPayment.test.ts](../../packages/core/test/subscriptionPayment.test.ts) |
| Retry time and terminating failure class | [cycleHardening.ts](../../packages/core/src/subscription/cycleHardening.ts) | [shared retry tests](../../packages/core/test/cycleHardening.test.ts) |

[Purity tests](../../packages/core/test/subscriptionPurity.test.ts) challenge the
package boundary. See [evidence and limits](#evidence-and-limits) before choosing
a runnable test scope.

Native retry defaults remain 24, 72 and 168 hours from each failure: three retry
slots and no next retry after failure four. The array length is the retry budget.
A timing override cannot change the `hard_do_not_retry` stop.

On the managed rail, `commerce_payment_control_prepare_provider_attempt`
checks all attempts on the cycle under the subscription lock. An unresolved
payer session can return `payment_control_renewal_attempt_unresolved`.
Reconcile the existing attempt before scheduling another charge. Use the
separate recovery setup handler for a customer changing a payment method.
Only `off_session_payment` and `recurring_charge` can spend an automatic
retry authorization. The forward leaves existing retry dates in place.

For a managed renewal with an automatic provider attempt, direct imports
that contacted the provider must identify the unattended flow. A blocked
preflight records a replayable receipt without replacing the active attempt.
The managed worker records `request_payload.providerFlow = 'renewal_preflight'`
and the no-call reason in `response_payload.reason`. It pairs `:record-attempt` with `:apply-result`. Under the
intent lock, a fresh eventless failure for a different active attempt raises
`payment_control_preflight_attempt_changed`. Reconcile the live attempt before
retrying. Custom workers must preserve those fields and the key pairing.
When two workers share a generation, the active `:prepare-attempt` and its
matching `:finalize-attempt` transition can still settle a synchronous refusal
whose reason differs from the preflight reason. The worker handles both
`provider_declined` and `blik_recurring_unsupported_bank` before checking
`processing`, `sent_to_provider` or `requires_action`. Only `requires_action`
can settle `off_session_sca_required`. A completed result retains its fingerprint and replay rules.
A prior payer failure cannot grant unattended authority, even after later
updates to the request. Older rows without a flow still require the existing
recovery evidence. A preflight-only renewal keeps its original retry schedule.

## Renew one cycle

The hosted charge and failure files are application policy facades over the
contributed P1 package mechanisms. The package receives the same M07 ports and
existing key/identity builders; it does not select a provider or regenerate keys.
Native renewal/retry stores are separate graph bindings. N1 never turns an
unknown provider result into a retry. The initial binding opens the existing
case before terminal recording and links N1 bookkeeping within that terminal
transaction; subsequent retry failure and case advance retain separate units.

The [local operator tick composition](../../server/bff/subscriptions/renewal-ticks.ts)
shows an injected clock, runtime ports and an outer platform-job lease. It calls
`runSubscriptionRenewalBatch` in
[subscriptionRenewalInvocation.ts](../../server/domains/subscription/subscriptionRenewalInvocation.ts).
The composition source has its own profile gate; this path is not a claim that
the disposable subscription profile exposes it.

| Step | Source | Refusal or invariant |
| --- | --- | --- |
| List due rows and process a serial, budgeted batch | [subscriptionRenewalInvocation.ts](../../server/domains/subscription/subscriptionRenewalInvocation.ts) | Due-list failure is explicit; deferred rows remain for a later invocation. |
| Obtain delivery admission before cycle/payment work | [callSubscriptionDeliveryAlignmentAdmission.ts](../../server/domains/subscription/callSubscriptionDeliveryAlignmentAdmission.ts) | Protected or malformed admission stops the row. |
| Validate stored method and declared rail capability | [paymentMethodLifecycle.ts](../../src/domains/subscription/paymentMethodLifecycle.ts) and [batch preflight](../../server/domains/subscription/subscriptionRenewalInvocation.ts) | A missing, revoked, mismatched or unsupported method cannot be guessed into charge eligibility. |
| Create/replay cycle artifacts, reserve and prepare the durable attempt | [chargeSubscriptionCycleOffSession.ts](../../server/domains/subscription/chargeSubscriptionCycleOffSession.ts) | Admission and reservation precede execution; attempt preparation must succeed before the provider is called. |
| Execute or preserve indeterminate provider state | [chargeSubscriptionCycleOffSession.ts](../../server/domains/subscription/chargeSubscriptionCycleOffSession.ts) | A thrown execution or prepared replay without acknowledgement must not trigger another automatic charge or be fabricated into a decline. |
| Propagate a recorded failure | [propagateSubscriptionCycleChargeFailure.ts](../../server/domains/subscription/propagateSubscriptionCycleChargeFailure.ts) | Dunning follows a failed payment result; provider uncertainty is a different state. |

Inspect [batch tests](../../server/domains/subscription/runSubscriptionRenewalBatch.test.ts),
[charge tests](../../server/domains/subscription/chargeSubscriptionCycleOffSession.test.ts)
and [failure-propagation tests](../../server/domains/subscription/propagateSubscriptionCycleChargeFailure.test.ts).
Useful falsifiers include malformed admission, replay without provider
acknowledgement, a reservation block and a timeout after dispatch. See
[evidence and limits](#evidence-and-limits) before choosing a runnable test scope.

## Recover payment

[paymentRecoveryHandler.ts](../../server/domains/subscription/paymentRecoveryHandler.ts)
is an HTTP handler. It validates the request and authenticates the customer
before consulting the recovery token. Its
[paymentRecoveryPorts.ts](../../server/domains/subscription/paymentRecoveryPorts.ts)
seam separates token evidence from the record/recovery operation.

Follow the ordering: enabled/method/body checks → authenticated session → SHA-256
token lookup → expiry/revocation and owner check → record RPC → validated
response. An owner-bound used token can reach the RPC's idempotent replay; a token
held by another authenticated customer cannot. Raw tokens and provider method
references do not belong in the successful response.

[Recovery handler tests](../../server/domains/subscription/paymentRecoveryHandler.test.ts)
challenge authentication-before-lookup, expired and wrong-owner tokens, replay
and the hash boundary. The
[BFF composition](../../server/bff/customers/payment-recovery/redeem.ts) supplies
auth and the selected adapter; its existence alone does not expose recovery in
every profile.

For the native retry binding, a provider capture observation is not sufficient
to report recovery as paid. Install the recovery-truth forward: only applied
captured settlement advances the counter, restores stock and records recovery.
A capture retained for review stays in the payment-truth evidence record; public
recovery returns `payment_failed` without those effects or a recovered receipt.
Exact redelivery is idempotent. The retry driver reports a row error so the host
can reconcile the review instead of treating the operation as successful.

Historical recovery receipts are checked against payment truth before replay.
Previously misapplied counter or stock changes require reconciliation; this
forward preserves those historical rows instead of reversing them automatically.

## Protect delivery

Moved to [Subscriptions](../../packages/core/docs/guide/concepts/subscriptions.md#subscription-delivery-alignment).

1. [Admission parser and caller](../../server/domains/subscription/callSubscriptionDeliveryAlignmentAdmission.ts)
   require an explicit usable decision before renewal artifacts.
2. [Delivery-alignment gateway](../../server/adapters/subscriptionDeliveryAlignmentGateway.ts)
   calls `subscription_delivery_alignment_admit_renewal` with subscription,
   scheduled instant and server-owned observation time.
3. The [managed schema baseline](../../supabase/migrations/00000000000000_platform_schema_baseline.sql)
   contains the durable admission, resolution and replacement-confirmation RPCs.
   Read the ordered migration contract in [Data and migrations](DATA_AND_MIGRATIONS.md)
   before changing that authority.

Inspect [admission tests](../../server/domains/subscription/callSubscriptionDeliveryAlignmentAdmission.test.ts)
and [gateway tests](../../server/adapters/subscriptionDeliveryAlignmentGateway.test.ts)
for delegation and fail-closed parsing. Those unit tests do not prove the RPC's
database behavior; the canonical contract and installed-schema evidence remain
separate.

## Available domain services

Two additional services are useful entrypoints for reading the domain:

| Service | Meaning and falsifier |
| --- | --- |
| [checkoutActivationBridge.ts](../../server/domains/subscription/checkoutActivationBridge.ts) | Distinguishes one-time payment from initial subscription activation, refuses missing reusable-method evidence and derives a stable activation key. [Bridge tests](../../server/domains/subscription/checkoutActivationBridge.test.ts) inspect those branches. |
| [automaticRenewal.ts](../../packages/platform/src/subscriptions/automaticRenewal.ts) with [renewal.ts](../../packages/platform/src/subscriptions/contracts/renewal.ts) | Orchestrates snapshot/claim, mandate, delivery admission, reservation, preparation and provider readback through injected ports. Typed native delivery-alignment denials return `deferred` in both single and batch results without terminalizing the claim; the same schedule is offered again only after lease expiry. Static gate refusals stay terminal. Admission receives the runner’s observation time. [Package tests](../../packages/platform/test/subscriptions/renewalEffects.test.ts) challenge replay and refusal boundaries; [PostgreSQL admission tests](../../tests/postgres/fulfillmentRenewalAdmission.test.ts) exercise persisted deferral, actual arrival, unchanged schedules and lease-expiry recovery. |

These are available source services, not evidence of mounting or profile
activation. Trace an actual caller and capability declaration before describing
them as a running flow. An adopter's composition must preserve their durable
attempt and idempotency boundaries.

If this renewal forward is pending, follow the
[stale renewal upgrade checklist](../../packages/core/docs/guide/upgrade/database-migrations.md#reconcile-stale-native-renewals)
before applying it. Complete the checklist before resuming renewal or retry dispatch.

## Evidence and limits

The links above identify implementation and tests to inspect. They do not record
results. Root Vitest discovers both shared `src/domains/subscription` and
server `server/domains/subscription` tests, including reference runtime composition
and renewal modal tests in the root shards. Core and installed package proof are
separate. Follow [Test scope and diagnostics](../../CONTRIBUTING.md#test-scope-and-diagnostics)
for execution; [Published Tree CI](../../.github/workflows/published-tree-ci.yml)
builds both reference profiles.

Some source tests depend on material absent from a selected preview. Record the
actual command, revision, outcome and skipped prerequisites; do not widen a
claim from a mocked service test to a database, provider or browser journey.

## Native future-term commands

Use the [native command adapter](../../packages/platform/src/subscriptions/postgresCommandStore.ts)
only after trusted customer/operator authorization. The host resolves SKU,
composition and unchanged address evidence. Preview stores the quoted next
agreement; send its accepted hash with the same actor/key and command to apply.
N2 commits future lines, cadence, event and actual-command receipt together,
without proration or repricing the current obligation. Applied/noop replay keeps
its original state, revision and event; conflicts, expired/stale quotes and locked
cycles refuse. Open dunning still refuses future-term changes; explicit pause
and cancellation use their lifecycle paths. With the lifecycle-closure forward installed, a
valid explicit pause reaches the serving adapter even during open dunning: it
closes recovery, terminalizes unpaid artifacts and writes the pause window and
event atomically. Live or prepared payment work still refuses closure. Captured
evidence arriving after unpaid closure is retained for operator review, including
on redelivery, without reopening the terminal cycle.
The existing native activation spine still requires captured-payment evidence;
commands cannot synthesize activation or execute a charge.
[Real-PG cases](../../tests/postgres/subscriptionCommandLifecycleCases.ts) cover
contention, rollback, locked prices, frozen claims and descriptor behavior.
