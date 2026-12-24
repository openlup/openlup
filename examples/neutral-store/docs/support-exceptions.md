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
unconfirmed renewal payments, manual net renewal reviews, paid activation gaps and refund balances marked
for payment review. Shipment exceptions without a successor, active holds,
waiting stock cases and failed document issuance, submission or delivery
have a four-hour P2 target. These are illustrative elapsed-time targets in
`host/support-exceptions.ts`. They use the source timestamp, including the
latest record update when no failure timestamp exists. Updates can move a
source target. The queue groups activation gaps per order and failures per document.
The source target for each document runs from its earliest current failure. The queue
uses the submission timestamp for a rejection (falling back to the document
update), and the request or delivery row's update for a failed request or
a failed or abandoned delivery.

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

If ownership cannot be read, for example because the assignment migration is
missing or the duty lead is no longer an active administrator, the list still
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
five minutes ago, and the store has no final result. The payment may already have been taken.
Often the run ended before the store saved the provider's reference. The payment can be
the first charge of the renewal or a later retry. A payment that
the provider still processes appears here too, after five minutes and until its event
arrives. The store does not charge this renewal
again by itself, and the case stays until the renewal has a final result.

If the payment succeeded, the case normally closes without you. The provider's signed
event names the payment, so the store saves the reference from that event, pays the
order and moves the next delivery date once. If the event does not arrive, use the
command below. Nobody can close the case from the panel yet.
An event that an earlier release accepted without effect stays without effect, also
when the provider sends it again.

If the provider refused the payment and the store has no reference, its event closes
nothing. The case stays open. The store starts no retry and sends the customer no
notice by itself. Nobody was charged.

1. Open the linked order. Note its amount, its currency and the subscription ID.
2. Look for that payment at the payment provider before you do anything else.
3. If the payment succeeded, do not collect again. Give the provider's payment
   reference and the case reference to the person who operates the store. They
   record it with the command below. The command cannot record a retry and answers
   `payment_ambiguous`. Then ask the provider to send the event of that payment again.
4. In every other case, give them the provider's answer. Do not create a new order
   for the same delivery.
   While the case of a retry is open, the customer cannot pause or cancel the subscription.

For a retry, ask for the event as soon as you see the case. A provider sends an event again
only for a limited time. The card provider of the starter's adapter allows it for 15 days after the
event in its dashboard, and for 30 days with its command-line tool. After that time the
payment stays at the provider and the renewal stays on this list. Do not refund or collect
on suspicion. If the provider shows that the payment succeeded, agree with the customer how
to continue.

```sh
./lifecycle renewal-result --configuration <id> --operation <renewal ID> \
  --reference <provider payment> --operator <name> --reason <text>
```

The renewal ID is the part of the case reference after the colon. The command also
accepts the whole case reference. In a deployed store, select the runtime database as
for `./lifecycle renewal`. The command also works while renewals are switched off. It
never charges.

Check at the provider that nobody refunded the payment. The command does not see a refund
and marks the order as paid.

The command reads the payment at the provider once, so nobody can declare a renewal as
paid. The provider must name the store's payment ID. The amount, the currency and the
account must match. The command prints one of these results:

- `succeeded`: the order is paid and the next delivery date moved once. A repeated
  command changes nothing.
- `pending`: the reference is saved and the case stays open. The provider's event or a
  later renewal run gives the result. If the payment waits for the customer, cancel it
  at the provider when the customer does not confirm it.
- `failed`: the store has a recorded refusal of this renewal, and the provider refused this
  payment too. The command changes nothing. If this payment can still be confirmed at the
  provider, cancel it there.
- `refused`: the output has a `code` and a `fix`, and the exit code is 1. Nothing changed.

The store keeps the operator, the time, the reason, the reference and the provider's
answer in `payment_provider_reconciliation_runs`.

| Code | Meaning |
| --- | --- |
| `operation_unknown` | No renewal has this ID. |
| `already_settled` | The renewal is paid with another payment. |
| `another_reference_saved` | The store has another payment reference for this renewal. |
| `reference_in_use` | The payment belongs to another order. |
| `payment_ambiguous` | The renewal has more than one payment attempt, for example a retry without a result. Look at every payment of the order at the provider and collect nothing else. If one took the money, ask the provider to send its event again. Refund only if two payments took money. |
| `payment_not_recordable` | The provider has the money, but the store cannot settle it. The command changed nothing. See [the next section](#a-paid-renewal-that-the-store-cannot-settle). |
| `refusal_not_supported_yet` | The provider refused the payment. This version cannot record a refusal, so there is no retry and no notice. |
| `provider_payment_absent` | The provider has no such payment. |
| `provider_payment_mismatch` | The provider names another order for this payment. |
| `provider_payment_unproven` | The payment adapter does not say which order the payment belongs to. |
| `provider_payment_unfinished` | The store recorded a refusal, but the payment can still succeed. Cancel it at the provider. |
| `provider_account_mismatch` | The payment is on another account of the provider. |
| `provider_money_mismatch`, `provider_capture_review` | The provider has another amount or currency, or did not take the whole amount. |
| `other_store_renewal` | Another demo in this database sold the subscription. Select the configuration of that demo. |
| `provider_mismatch`, `payment_scope_mismatch`, `payment_rail_unavailable` | The selected configuration has another payment provider, account or mode. |
| `readback_unsupported` | The payment adapter cannot read a payment. |
| `provider_result_unknown` | There is no usable answer, for example because the reference is wrong. Check it and repeat the command. |
| `renewal_changed` | The renewal changed while the provider was asked. Repeat the command. |
| `payment_not_prepared`, `input_invalid` | No payment of this renewal waits for a result, or an option is not valid. |

A search at the provider is not part of the starter. The renewal binding accepts
one. A reference that it finds does not finish the renewal by itself, so the case
stays on this list. The provider's next event finishes it, or for a first charge the command.

### A paid renewal that the store cannot settle

The store recorded a refusal, and then the command proved that the provider has the
money of the same renewal. The command answers `payment_not_recordable` and changes
nothing. The automatic retry can still charge the customer, and a message with a payment
link can still reach them. Act before the retry is due:

1. Do not collect again.
2. Pause the subscription under Customers in the operator panel. The pause ends the
   retry and the payment links, cancels the messages that wait to be sent and skips this
   delivery.
3. Settle or refund the payment at the provider.
4. Resume the subscription when the customer wants the next delivery.

If the panel refuses the pause, the store's care settings do not allow it while a payment
is open. Then cancel the subscription, or ask the person who operates the store to allow
the pause.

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
