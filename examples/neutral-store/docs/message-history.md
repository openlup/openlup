# Inspect a customer message

Sign in as an administrator and open **Communications**. Select **Order**,
**Agreement** (subscription) or **Delivery** (shipment), enter the UUID and
choose **Show history**. Repeat the search after a status check.

The newest 50 matching entries appear first. Order history covers payment,
checkout, cancellation, refund and shipment notices. Delivery narrows the
search to a parcel. Agreement history covers subscription change receipts,
reminders and customer payment notices. Identity challenges and operator
messages are excluded. The fixture has no customer history.

The v1 preview describes the message with private fields removed. It does
not reproduce the original bytes. Processing attempts count work on the
source. Delivery evidence shows the latest recorded send claim or failure
time, result and provider observation time when available. **Deferred** means
the host postponed sending before contacting the provider. No provider check
is needed for that deferral. A later attempt has its own timestamp.
**Captured** records a local message without exposing its contents.
An unknown result requires a provider check even when a copy is unavailable.
Acceptance alone cannot prove delivery. A suppression reason explains why
processing stopped when the source recorded one.

## Send one more copy

Only a processed **Parcel delivered** notice from a paid storefront order
qualifies. The original must use the standard parcel UUID template, have
unique provider evidence of delivery and match the current test sender,
approved mailbox and rendered content. A replaced parcel, a refusal, a
bounce or a complaint blocks the action. Checkout links and payment
reminders stay read-only, including expired and superseded messages.

1. Check the message UUID and preview. Select the reason and confirm the
   original test recipient.
2. Choose **Send again** once. The host checks eligibility again immediately
   before transport. It never runs the shared event again.
3. Check the linked copy and its separate delivery result. The host records
   the administrator, reason, time and original UUID in the private capture
   directory. Keep that directory durable and shared across host processes.

If the reply is lost, search again. A repeated request reads the same copy.
An interrupted request can leave an audit entry without a confirmed send.
If evidence is missing or unknown, check the provider before acting. Run
`./lifecycle mail-status` with the original test binding to reconcile
accepted sends. An unknown attempt without an accepted reference requires
manual provider investigation. Never clear a receipt or reset an outbox event.
