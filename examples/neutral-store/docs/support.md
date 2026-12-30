# Buyer requests and staff access

## Submit and check a request

Sign in with a customer account. Open Support or Privacy, then **Submit and
track requests**. The store email is contact information only. In the native
starter, request an export or erasure for staff review. The fixture has no
durable intake. If the panel says requests are unavailable, check your session
and ask the store to check the installation before submitting.

From an order, request contact about an address change before a shipment
exists. The starter accepts pending payment and paid orders. Contact the store
directly once shipment preparation starts. For a current invoice, describe
the correction and list the field names. Keep private details out of the note.
None of these submissions changes an order, a document or personal data.

Keep the reference returned by the host. On a lost response retry the same
button with unchanged input. After reloading, check the history before
starting another request. API callers must retain the original Idempotency-Key.
Reusing it with different input fails. The history shows up to 100 requests,
pending first. Staff can look up an older reference directly.

## Help with one unpaid renewal

In **Dunning & Failed Renewals**, select **Open payment case** on the
unpaid renewal. Check the subscription, order and amount. Opening the case
requires an active communications roster entry as well as admin access.
If the case cannot open, check access in Diagnostics and refresh. If the
case has disappeared, verify payment on the order.

Choose **Queue recovery link** when offered. This queues a private notice.
The buyer decides whether to request a retry. Verify delivery and payment
separately. After a lost reply, reopen the case. If a link already exists,
check delivery before taking further action. If the panel says that the
customer has already confirmed, send nothing: the next renewal run tries to
charge. If the payment does not come, run the renewal command with
`--diagnostics`. Manual net renewals require separate review.
The store finishes unresolved payments by itself.

## Review a request

Sign in as an admin. For a shipment date, open **Customers**, find the
buyer and choose **Shipment date requests** on the matching subscription.
Only requests for that agreement's current cycle appear. Suggesting a date
records a handoff. The buyer must review and confirm the change in the
account. If the cycle changed, ask the buyer to review the current shipment.

For the full queue open Privacy. The queue shows 100 requests at a time,
pending first and then newest first. Select **Load more** for the next page.
Search by reference to open one request. Check the original
document or order in the authorized system. Use a verified contact channel
for any missing details. Recheck shipment status before changing delivery.
Record a handoff only after forwarding to the responsible team. Record a
refusal only after the decision. Refresh the buyer view to see the outcome.
Both decisions are final for that reference. A handoff still awaits completion.

For invoice corrections, choose **Review invoice and payment**. Read the
prefilled order and its invoice. Match the request's document ID against
`operator.invoice` → `documents[].documentRef`. Check the captured buyer,
issue status, delivery records and any correction referencing that original.
If the link is missing or a provider result is unknown, reconcile manually
before retrying. Record the support decision before a correction is issued.
A partial refund requires separate document review. Never use a full
reversal to correct a partial amount. Confirm payment and document outcomes
independently. The buyer can verify an available document from the order.

The queue contains references, dates and status. Original invoice text and
staff identity stay in restricted account history. Restrict its retention
and export to authorized personnel. The native privacy list includes pending
requests, including forwarded requests, and the latest 50 completed erasures.
Approve exports and execute erasures only through independently configured
handlers that verify the subject, scope and outstanding obligations. The
starter supplies no delivery, identity proof or completion sync for external
privacy services. Reconcile those outcomes in the authoritative service.

## Enable staff access

When a PostgreSQL connection is configured, `host/server.ts` wires the direct
operator identity directory and invitation store into `composeNativeBindings` by
default (using `<origin>/admin` and a 7-day invitation lifetime) and closes both
pools on startup failure or shutdown. Custom hosts calling `composeNativeBindings`
directly can pass the optional `staff` binding with their own identity directory,
invitation store, approved redirect destination and host invitation lifetime in
seconds, closing those pools when the host stops; without a staff binding the
native controls remain disabled.

Invite a human admin from Staff. Verify the invitation through the trusted
operator OTP flow. Pending invitations confer no access. Check that the new
admin can find a reference, then remove that admin from a different admin
session. Removal revokes sessions. Confirm the former admin can no longer
open the queue. A support roster entry alone never grants admin access.

## Upgrade

Apply the starter upgrade and run the installation service again as the
installer. The portable migration adds the restricted customer_support_receipts
function. A missing function blocks receipt reads and submission. Never grant the runtime role raw
event access. Keep the function when rolling back clients so retries retain history.

For an existing owned client, compare owned/client/src/account.tsx with the
managed template at templates/owned-client/unit/src/account.tsx. Copy the
localized support link into both tabs, preserving custom navigation and
working store integrations. Verify the link opens the request history without
creating a receipt. A pristine new scaffold includes the link.
