# Orders

Read order state alongside settlement, shipment and hold records to decide what
can happen next. For store construction, authorization and command replay,
use [Compose order management stores](../how-to/build/oms-stores.md).

## Order state and money

An order status is not a payment status or a shipment status. The shared
`OrderStatus` vocabulary includes `draft` and `failed`, but the native database
order constraint does not accept those values; do not treat the shared union
as a transition sequence for every store. Find the contracts through
[Exports](../reference/exports.md), and check
[Maturity](../reference/maturity.md) and [Limits](../reference/limits.md)
before selecting a store.

Native settlement success requires a `pending_payment` order and changes it to
`paid`; a linked payable subscription cycle becomes `paid` in the same operation.
A failed settlement changes the intent to `failed` and leaves the order
unchanged, allowing another settlement while the order remains payable.
Replaying the recorded settlement key returns its receipt; a new key against
an already settled intent refuses with
`commerce_settlement_record_intent_already_settled`.
Payment evidence and application to local state are separate concerns; see
[Payments](payments.md) and [native payment truth and review](subscriptions.md#native-payment-truth-and-review).

Native shipment advancement does not change the order to `fulfillment_pending`
or `fulfilled`. Read parcel evidence for physical progress rather than waiting
for those order values. Reservation-backed checkout expiry can instead mark an
eligible unpaid order `expired`; see
[checkout recovery](../how-to/build/checkout-recovery.md).

## Cancellation and refund records

Unpaid cancellation applies to `pending_payment`, after checking current payment
evidence; it records `cancelled` and releases the order's held purchase
reservations. The [command boundary](../how-to/build/oms-stores.md#separate-commands-from-reads)
explains payment refusals and late capture review.

Manual mark-refunded changes a `paid` order to `refunded` as an external refund
record. It executes no payment-provider refund, refund notification or accounting
reversal. These order commands do not cancel an active subscription or alter
its schedule; subscription lifecycle remains a
[separate boundary](subscriptions.md#lifecycle-in-durable-storage).

## Holds and returns

A hold is a separate record, not an order status. Active holds block the
fulfillment eligibility evaluator with `active_hold`; releasing a hold does not
bypass its other payment, address, risk, inventory or subscription-cycle checks.
Closing an order as `cancelled` or `refunded` automatically releases
machine-created holds, while human-created holds remain.

A return request has its own `requested`, `approved` or `rejected` state.
Approval and rejection require `requested` for a fresh decision and emit return
intent events; they do not receive goods, restock inventory or execute refunds.
The [return request recipe](../how-to/build/oms-stores.md#record-return-intent)
covers ownership, quantities, reason codes and replay.
Use the [refusal reference](../reference/refusal-codes.md) for code vocabulary.

## Read a bounded settlement report

Run this server-side report on a native PostgreSQL reporting connection dedicated
to one installation. The host must authorize the requested orders, select the
provider and account from trusted configuration and supply a read-only executor
with access to the underlying order, settlement, subscription and payment
evidence relations and the paid money reader. The normal application role may
lack those reads. Keep those permissions separate from the storefront.

```ts
import { createPostgresCommerceSettlementReadPort } from "@openlup/platform/commerce/server/postgres";

export function readLiveSettlement(
  reportingConnection: Parameters<typeof createPostgresCommerceSettlementReadPort>[0],
  installationId: string,
  provider: string,
  providerAccountRef: string,
  orderIds: readonly string[],
) {
  const report = createPostgresCommerceSettlementReadPort(reportingConnection, {
    installation: installationId, provider, account: providerAccountRef, mode: "live",
  });
  return report.read(orderIds);
}
```

For local simulator proofs select provider `"sandbox"` and mode `"test"`,
omitting the account. These observations cannot enter live totals. Include the
simulator attempt and observation tables and `subscription_renewal_outcomes`
in the reporting role's read access. Direct sandbox renewals use the renewal
ledger. The settlement transition must match the frozen operation, the
successful sandbox observation and the terminal receipt. For these renewals
`evidenceId` identifies the observation, `renewalId` identifies the operation
and `truthId` and `attemptId` remain null.

Supply 1 to 100 distinct, canonical lowercase UUIDs. One statement reads a
consistent database snapshot. Keep the requested list and compare it with the
returned order IDs. Save the schema version, digest, scope and read time.
After interruption repeat the entire bounded read and replace the old batch.
Identical facts in a different request order yield the same digest. The digest
covers the facts and excludes read time. Separate batches may observe different
commits. This API has no historical cutoff or cross-batch completeness guarantee.

Only include eligible observations in totals for the configured payment mode
and account. Keep totals separate by currency and parse decimal minor-unit
strings with `BigInt`. A missing capture, pending review, unqualified provider
or conflict prevents a complete total. A captured amount records a customer
payment. Bank settlement, taxes remitted, shipping cost and margin require
separate evidence. The breakdown is nullable for legacy data. The reader
supports sealed version 2 money, tax-exclusive `commerce.v0` quotes reconciled with effective order items,
and retained undiscounted `net_fixed` renewals with matching cycle and operation
evidence (`native.purchase-renewal.v2`).

Only an active subscription activation record confirms an initial subscription
purchase. A provisional or compensated declaration alone leaves the purchase
type unknown. Keep the captured amount and check the activation record before
counting a new subscriber. Repeat the read after a repair.

Refund observations are audit references. Sum only one reconciled balance per
order. Accepted refunds must carry the same provider account and payment mode
as the capture. Missing scope on historical refunds leaves the balance unknown.
A malformed typed refund can invalidate the balance even if its amount
matches the order. A missing balance, an unlinked delta or an ambiguous mixture of cumulative
and incremental evidence leaves the net effect unknown. An order status alone
cannot establish the refund amount. A known refund may lack line and tax
allocation. Keep disputes and reversals separate from periodic revenue reports.
