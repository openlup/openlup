# Review support exceptions

Sign in as an operator and open **Exceptions**. Choose **Review exceptions**
on an order, customer or subscription to narrow the list. Use **All exceptions**
to clear that filter. A failed read means availability is unknown. Refresh from
the start after restoring access or resolving a case.

By default, use the displayed reference as the external support ticket key.
Check that ticket for an assignee before acting. If the ticket system fails,
restore access there. Reading a case never claims it.

Inspect the linked order or customer and use the
source workflow with its own permission checks. Refresh after resolution.
Stock waits and manual net renewal reviews can precede an order. Use the
subscription ID on the customer record for these. Review tax and payment
manually for net renewals. The queue never retries or moves money.
For a declined net renewal, point the customer to the account: only they can
pause or cancel the subscription. The store also sends them one notice that
says so. You cannot charge, pause or cancel it for them, and cancelling the
unpaid order does not restart it. Leave that order as it is: the pause or the
cancellation by the customer also closes it.

## Hand off a case without an external ticket system

Ask the database owner to configure a duty lead and a different supervisor
under **Provision operator rosters** in
`node_modules/@openlup/core/docs/guide/how-to/build/customize-the-starter.md`.
Verify both active administrators in [Diagnostics](customization.md#check-operator-access-and-stock).
The [background worker](ownership.md#background-worker) runs the care job every
five minutes. Refresh the case after the next run. If ownership is still unknown,
read the last line for `care` in the output of the host before assigning. It must say
`ended`, not `failed`.

1. Check the responsible operator and UTC deadline. The lead is responsible
   until an active administrator selects **Claim**.
2. As the owner, select a colleague by email and choose **Transfer**. Keep
   working the case until the colleague opens it and selects **Accept**.
3. Reopen the case. Verify the new owner, unchanged deadline and latest
   entries in **History and original deadline UTC**. The supervisor alone
   can set a later UTC deadline with a reason. Keep customer details out
   of the reason. The original target stays visible.
4. If a reply is lost, reopen the case and read ownership and history before
   trying again. An unknown owner blocks assignment. Wait for the scheduled
   check, ask the database owner to repair the roster or storage, or ask
   the supervisor to verify a suspected reopening, as indicated on screen.

For integration, read `operator.exceptionsList` again after each command.
Use the case `reference`, `assignment.occurrenceId` and current
`assignment.revision` as `expectedRevision` with `operator.exceptionsAssign`.
Send `action` as `claim`, `transfer` with a `recipientId` from `staff.members`,
`accept`, or `extend` with `dueAt` and `reason`. Keep the same idempotency key
only for the identical command by the same administrator. After a stale
revision, reload the case before deciding what to do. A command receipt
identifies a revision. The current assignment may already have changed.

## Starter policy

The PostgreSQL binding for `operator.exceptionsList` requires a current
operator on every page. Send an optional `scope` with `kind` (order, customer
or subscription) and UUID `id`. For one refund case, send the order scope
and the exact `reference` from `operator.returnInspect` (`review.finance.reference`).
The queue matches both before pagination. Pass the returned `next` as `after`
unchanged, with the same scope, reference and cutoff. The default limit is 25 and the maximum is 50.
The live queue sorts by the effective deadline (`dueAt`) to the millisecond,
then by case reference. It uses the current assignment deadline, including
any extension, or the source target when the case has no assignment.
The fixture host has no financial case history.

The starter assigns a one-hour P1 target to open indeterminate payments,
unconfirmed renewal payments, renewal payments to be returned or checked,
manual net renewal reviews, paid activation gaps and refund balances marked
for payment review. Shipment exceptions without a successor, active holds,
waiting stock cases and failed document issuance, submission or delivery
have a four-hour P2 target. These are illustrative elapsed-time targets in
`host/support-exceptions.ts`. They use the source timestamp, including the
latest record update when no failure timestamp exists. Updates can move a
source target. The queue groups activation gaps per order and failures per document.
The source target for each document runs from its earliest current failure. The queue
uses the submission timestamp for a rejection (falling back to the document
update), and the request or delivery row's update for a failed request or
a failed, abandoned or unresolved delivery. If no current fault has a date
that fits both the displayed timestamp and the four-hour target, the queue
uses the document creation time. If that is also unusable, 1 January 1970
UTC marks an unknown date. These approximations keep the case visible in a
stable order. Neither establishes when delivery failed or succeeded.

Apply `20261227140013_support_document_delivery.sql` before updating the
starter. Earlier hosts can miss new cases. After upgrading, run the usual
staffed care batch. It picks up existing uncertain deliveries and assigns
a four-hour deadline from first observation when the failure time is unknown.
The same assignment and deadline survive retries. The last outstanding
fault on the document must clear before the case closes.

For an expired claim, missing proof or uncertain result, keep the case
assigned. Check the original delivery reference with the transport owner.
Do not send the document again. Escalate unresolved results to accounting. A matching send
receipt confirms transport acceptance only. A download notice cannot confirm
attachment delivery. This queue cannot mark an uncertain send successful.

An active subscription may still lack its renewal terms. The buyer and
operator see that the original order is already paid. Do not collect again.
Have a runtime operator run `./lifecycle activation-gaps` and match the order
reference. A `renewal_attachment` gap needs separate authorization for
`repair-activation` when offered. Otherwise escalate. For grouped purchases,
check each interval and its refund hold in Orders. Refresh both views after
reconciliation.

Choose **Overdue only** to show work due through the time of the first
read on your device. Each page keeps the same inclusive `dueThrough` cutoff
until refresh. The source time and age at read describe the current evidence.
They never prove resolution. Refresh from the start after an update, a
changed roster or a handoff.

If ownership cannot be read, for example because the duty lead is
no longer an active administrator, the list still
opens and pages. Every case then shows **Ownership unknown**, and the queue
sorts by the source target. `next` carries `order: "source"`, so later pages
keep that order even when ownership is readable again. In this state **Overdue
only** and a cursor from the earlier deadline order return
`support_queue_unavailable`. Clear the filter and refresh from the start. Restore
access and refresh before assigning work.

An empty list does not prove shipment or settlement. Open **Orders** to
inspect a missing shipment. Open **Returns** to check a request and its
receipt. Check stock with the warehouse and match the actual refund to the
balance on the order. Reopen the linked exceptions to check remaining work.

With a configured roster, use `assignment.dueAt` for the effective deadline
and `assignment.originalDueAt` for the first target. Neither a source update
nor a transfer resets the clock. Where the opening is unknown, the clock
starts at detection and the panel flags the unknown prior age. Scheduled
checks assign the case to the supervisor each time an owner loses access.
Until that check, the queue shows ownership as unknown. When the current
deadline passes, the scheduler escalates once, even if nobody claimed the
case. An extension sets a new deadline that can trigger another escalation.
The panel shows up to ten assignment history entries, newest first.
A transfer shows the responsible operator and proposed recipient. Acceptance
shows who accepted and the previous owner. If the preceding revision is
missing, the previous owner stays unknown. Check the current owner above
the history before acting.

Securing stock ends the current assignment. If the same subscription
returns to waiting for stock, refresh after the next scheduled check.
The previous transfer expires. The new occurrence uses the stock wait's
original opening time and may already be overdue.

Refund review
reads `payment_order_refund_review_orders()`, which computes a refund balance
only for orders with refund, dispute or held-group evidence. Activation gaps
still check purchase-group links for each paid order, so measure read time on
the store's volume before adopting the query.

### A renewal payment is not confirmed

**Renewal payment not confirmed** means that a run asked for this payment more than
five minutes ago, and the store has no final result. The payment may already have been
taken, so the store does not charge this renewal again. It asks the payment provider by
itself, after one minute at first and at most six hours apart, and then the case closes:
the renewal is paid, or the customer gets a message. Do not create a new order for the
same delivery.

The case stays open while the provider still works on the payment, does not answer, or
reports another amount, currency or account than the renewal has, or refuses it with a code that the
store does not know. A person can cancel such a payment at the provider. A renewal with sales tax
on top also stays open when nobody can find its payment, because nothing proves that the
customer was not charged. If a case is still open after three days, look for the payment at
the provider. If the customer paid, the command below records it.

### Renewal payment to be returned

The provider collected two payments for one renewal, or one for a renewal that ended
unpaid. The store booked at most one of them. The case names the other payment. With the
card adapter it goes back to the customer once, in the next runs, and the case closes when
the provider confirms the refund.

With an adapter that can refund, the signed refund event alone never closes this case. So
after a refund made by hand in the panel of the provider, the case can stay although the
money is back: while the store cannot read the payment or the provider's record does not
match the renewal, after a partial refund, or after the store's own refunds failed for 30
days. It stays for good when the adapter cannot read the payment at all, or does not say
`alreadyRefunded` for a refused refund. Check at the provider before you return a payment
again.

### Renewal payment to be checked

The renewal is paid. The provider also reports this payment for it, and the store cannot
prove that it is a second one. It can be the same payment under another name, so the store
does not return it. Check in the panel of the provider whether the customer paid twice. If
so, return this payment there. The case closes when the provider reports that the money went
back.

The bank adapter cannot list or return payments. So a second payment at the bank always
appears here, or under **Renewal payment to be returned** when the store saved the names of
both, and a person returns it at the bank.

### Record a renewal payment before the store does

The store records the same result by itself as soon as it can ask the provider or gets the
event, also for a refusal and for a retry, which the command does not record. Use the command
when a case stays open although the provider shows the payment.

```sh
./lifecycle renewal-result --configuration <id> --operation <renewal ID> \
  --reference <provider payment> --operator <name> --reason <text>
```

The renewal ID is the part of the case reference after the colon. The command also
accepts the whole case reference. In a deployed store, select the runtime database as
for `./lifecycle renewal`. The command reads the payment at the provider once and never
charges. The provider must name the store's payment ID, unless the store saved this
reference already. The amount, the currency and the account must match. The command does not see a refund and marks the order as paid, so
check at the provider first that nobody refunded the payment. It prints one of these results:

- `succeeded`: the order is paid and the next delivery date moved once. A repeated
  command changes nothing.
- `pending`: the reference is saved. The next renewal run asks again.
- `failed`: the store already has the refusal of this renewal. Nothing changed.
- `refused`: nothing changed. The output has a `code` and a `fix`, and the exit code is 1.

The store keeps the operator, the time, the reason, the reference and the provider's
answer in `payment_provider_reconciliation_runs`.

### A paid order has no tracking

Open the order in Orders. A missing parcel does not prove a carrier attempt.
Check the active holds, stock and pickup availability first. Resolve the cause
or ask the buyer for a supported alternative. Refresh before deciding.

- If there is no parcel and the paid event is queued or running, let that worker finish.
- For a discarded event with a local retry recommendation, give the event ID
  to the recovery operator. Recheck eligibility there. This view cannot retry it.
- If the current parcel has been handed over, is in transit or has arrived,
  check tracking even when a manual handoff has no dispatch reference.
- Inspect a dispatch draft with the warehouse. Check holds, destination
  availability and competing commands. A draft cannot confirm that a worker
  can start. If an operator recorded success or a competing command may have
  created a shipment, reconcile with the carrier before taking action.
- Wait and refresh during active processing. Inspect local work if cancellation,
  an expired claim or an exhausted retry budget prevents submission.
- Before handoff, a confirmed command alone leads to tracking. If an external
  dispatch record also exists but the drawer has no direct dispatch ID,
  reconcile with the carrier using the current parcel ID, even when the
  command is confirmed.
- Reconcile an accepted but unconfirmed command or an uncertain outcome.
  This includes a submission that was in progress when the parcel was
  cancelled or the worker's lease expired.
- If the current parcel has no handoff or dispatch evidence, check the local
  paid event and warehouse work. Do not send another parcel.
- Reconcile an unknown handoff against the original dispatch reference. Read
  both tracking references for a replacement. A label proves neither handoff
  nor arrival. Retrieve an existing label through the optional store reader.
- Cancel only while the shipment owner allows it. After handoff use tracking
  and the return process. Keep a replacement outstanding until it arrives.

The optional `includeDispatch` detail read adds guidance only. A changed parcel,
a changed hold or unreadable evidence requires a fresh read. Never create a second shipment
to resolve an unknown outcome.

### Help with one future shipment

Open an active subscription in the buyer account and expand **Get help with
one shipment**. Choose the topic and keep the request ID. The request names
one agreement and its scheduled date. It contains no new address or payment
details. For an already paid order, start an address request from that order.

For a date request, open **Customers** and choose **Shipment date requests**
on the buyer's matching agreement. For other topics use the
[full support queue](support.md#review-a-request). Verify the scheduled date. Decline the request or record a handoff while the
shipment is still eligible. A handoff makes no change to products, dates,
money or addresses. If the cycle has moved, review the new shipment with
the buyer. Never use an agreement-wide edit to promise a one-off exception.

For a date request staff can suggest a date when forwarding. In the account
open **Review suggested date** on that shipment. Check the original cycle,
new date and current agreement. Only buyer confirmation can reschedule the
renewal. A suggestion for a different cycle cannot be applied to this one.
Other topics remain requests for help.

The buyer separately confirms supported changes in the account. Classic
and sized line reviews show the original and proposed amounts, difference,
effective cycle and edit deadline. The separate checkout bundle review
shows the renewal date and totals. The editor checks the cycle and deadline again at
confirmation. A quote made before this update can require a fresh review.
A completed command keeps its original receipt. Additional classic units
require current availability. An unchanged or reduced quantity does not
consume extra availability. Use the existing order and agreement history
to verify the result after refresh. A forwarded request alone is not proof
of a change.

### Match a received return to the order

Open the return reference in Returns. Check the original paid position and
quantity, including the box and line key when present. Match the order item
ID when a loose item has the same SKU. Record one condition for the whole
receipt. Reopen the return to check **Condition at receipt**. Returns calls
`operator.returnInspect` with `includeReceiptAndHandoff: true` to request
`review.receivedCondition` and, on finance cases, `review.finance.proposedId`.
Older callers that omit this flag receive neither field. If the authorized
reader `decideReturnStock.readCondition` is absent or cannot confirm the
condition, the requested condition is `null`. Check with the warehouse before acting.
Read stock disposition and movement separately for each item. Without a
matching read the movement stays unknown. Receiving an item does not
authorize a payment or end the subscription.

For a partial approval enter the amount in the order currency's minor units.
Approval and receipt require an active administrator with the matching
Commerce operator row. Reopen the received return and choose **Open refund case**
under **Finance**. This opens just that return's exception, even when the
order has several. If the case disappears, recheck the payment evidence.

- With external tickets, look up the displayed reference and confirm the assignee there.
- With [native assignments](#hand-off-a-case-without-an-external-ticket-system),
  check the responsible operator and choose **Claim** if unclaimed. Select
  the active administrator handling finance by email and choose **Transfer**.
  Share the case link with that colleague. You remain responsible until they
  select **Accept**. Reload to verify their email, acceptance and original
  deadline in the case history. Finance is a responsibility within the
  store. No separate finance permission is granted.

A handoff leaves the payment unchanged. Compare the approved lines,
quantities and amount with payment evidence. Keep an unmatched or uncertain
transfer open. The case closes only when the store has recorded which refund
paid the return. For a refund made from the order or outside the store,
[match it to the return](customization.md#match-a-refund-to-the-return-that-it-paid).
When a discount splits one source line across paid items, a refund for part of
that line cannot identify which item was returned. Refund it from the order and
match it. **Refund** on a received return covers its
items or the whole order through the simulator or an adapter in test mode.
**Request remaining order refund** is limited to an eligible whole-order
return on a supported rail outside renewal.
A manual order status is never a payment receipt.

Check tax reversal, correction document and delivery separately in the
order tools. A settled balance does not prove document delivery. For buyer
notices, open Communications, choose Order and enter the order UUID. Missing
history leaves delivery unknown. Compare the buyer's order settlement after
refresh. That balance covers the whole order, including refunds for other items.
